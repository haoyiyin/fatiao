/**
 * ipc.ts — #169 灵感页的两个通道：`ideas:cards`（读盘上缓存 + 后台增量更新）与
 * `ideas:dismiss`（写一条 dismissed 记录；写盘实现在 ./dismissed.ts）。
 *
 * QA-1026 §3（用户原话）：「打开秒开（读盘上已有内容），后台增量更新；数据没变就不
 * 重算；1 小时算过期。」所以这一版把「生成」从「每次打开都同步跑一遍」改成**
 * 读缓存 + 后台重算**：
 *
 *   refresh:false（默认）
 *     1. 采一次素材、算指纹（`sources.ts#hashIdeaSources`）；
 *     2. 磁盘缓存存在、指纹没变、语言没变、且没超过 1 小时 ⇒ **立刻**回缓存，
 *        一次模型都不问（`stale` 不出现）；
 *     3. 指纹变了 / 语言变了 / 超过 1 小时 ⇒ 仍然**立刻**回上一批卡（`stale:true`，
 *        同一响应里），并在后台排一次重算；重算完用 `ideas:updated` 推给渲染端
 *        （页面静默换卡，用户不会看到 spinner）；
 *     4. 磁盘上根本没有缓存（冷启动）⇒ **不再同步生成**（#177：首屏宁可是空白，
 *        也不要先闪一页模板卡 / spinner）。立刻回 `{ items: [], pending: true }`，
 *        排一次后台重算，生成完用 `ideas:updated` 推过来。
 *   refresh:true（重试按钮）
 *     同样**不阻塞等模型**：有盘上旧卡就先回旧卡，没有就回 `{ items:[], pending:true }`，
 *     再排一次后台重算。这个通道永远不等模型。
 *
 * #177（用户原话：「ideas 也不要先画，等生成完再画；等待时不要转圈，空白就行」）：
 *   `pending:true` 的唯一含义是「主进程正在生成，页面保持空白，别显 Empty」。
 *   生成结束（成功 / 空结果 / 失败被吞）一律 `publish({ items })`（空数组也算），
 *   渲染端据「有没有既有卡片」决定换卡还是落到空态。
 *
 * 三条硬约束（§3.3）：
 *  · **单飞**：同一时刻最多一次后台重算；连打的调用用 dirty 位合并成一次
 *    （`cache.ts#createRegenerationQueue`）。
 *  · **空结果不落盘**：`writeCache` 自己就拒绝空 items，缓存里上一次的内容原样保留。
 *  · **重算失败不动缓存**：后台失败被吞掉，磁盘上还是上一次那份好的。
 *
 * 照 activityIpc.ts / sessionIpc.ts 的既有约定：async handle + `Result` 信封 +
 * `isTrustedSender` 闸门 + try/catch 兜底 —— 渲染端**永远**拿到一个可判定的信封。
 *
 * 分两层，让 §3 的门能在普通 node 里打：
 *   `createIdeasCardsService(deps)` —— 纯逻辑，所有外部能力（dataRoot / 时间 /
 *   completeSimple / 缓存读写 / 指纹 / 发布 / 调度器）都是注入的。
 *   `registerIdeasIpc(getMainWindow)` —— 薄壳，只把 ipcMain.handle 接上去。
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { isTrustedSender } from '../ipcSender'
import { getDataRoot as settingsDataRoot } from '../settings/store'
import { collectIdeaSources, hashIdeaSources, readUiLocale, type IdeasSources } from './sources'
import { deriveIdeas, type IdeaCard, type RawIdea } from './rules'
import { rewriteIdeas, type RewriteCompleteSimple } from './rewrite'
import { dismissIdea, filterDismissed, listDismissed } from './dismissed'
import {
  IDEAS_CACHE_TTL_MS,
  IDEAS_CACHE_VERSION,
  createRegenerationQueue,
  isFresh,
  readCache as readIdeasCache,
  writeCache as writeIdeasCache,
  type IdeasCachePayload,
} from './cache'

// ── Result 信封（照 activityIpc.ts 的形状） ────────────────────────────────
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return { ok: false, message, ...(fatiaoCode ? { fatiaoCode } : {}) }
}

/** §3.1：一小时算过期（正本在 ./cache.ts，这里再导出一次保持旧 import 可用）。 */
export { IDEAS_CACHE_TTL_MS }

export interface IdeasCardsPayload {
  items: IdeaCard[]
  /**
   * true = 这批卡是**上一次**的结果，主进程正在后台重算，稍后 `ideas:updated`
   * 会推新的过来。缺省（不存在 / false）= 这就是当前最新的一批。
   */
  stale?: boolean
  /**
   * true = 主进程**正在后台生成**、盘上还没有可画的东西：#177 的「先不画」。
   * 渲染端此时保持空白（不显 Empty、不转圈），等 `ideas:updated` 或下一次调用。
   * 缺省（不存在 / false）= 这批就是当前结果（空数组 = 真的没有卡片，可显 Empty）。
   */
  pending?: boolean
}

/**
 * 内存里对「上次落盘内容」的镜像。**不是**判定依据（判定只看磁盘缓存），
 * 只给自检/诊断读一眼
 * （`ideas/dismissed.selfcheck.mjs` 用它断言缓存里存的是过滤后的 items）。
 */
export interface IdeasCache {
  at: number
  items: IdeaCard[]
}

export function createIdeasCache(): IdeasCache {
  return { at: 0, items: [] }
}

export interface IdeasServiceDeps {
  /** sender 是否为主窗口（真实现 = isTrustedSender；selfcheck 直接给真假）。 */
  isTrusted: (event: unknown) => boolean
  /** dataRoot；取不到回空串（调用侧回 E_NO_DATAROOT，不读盘）。 */
  getDataRoot: () => string
  /** UI 语言（模板句子的 zh/en 选择）。 */
  getLocale: (dataRoot: string) => string
  collect: (dataRoot: string) => IdeasSources
  derive: (sources: IdeasSources, opts: { locale: string; recentIds?: string[] }) => RawIdea[]
  rewrite: (
    raw: RawIdea[],
    completeSimple: RewriteCompleteSimple | null,
    opts: { locale: string },
  ) => Promise<IdeaCard[]>
  /** 已经删掉的卡片 id（`<dataRoot>/ideas/dismissed.json`；坏文件 ⇒ []，不抛）。 */
  listDismissed: (dataRoot: string) => string[]
  /** 当前模型的一次性 completion（没配模型 ⇒ null，不抛）。 */
  completeSimple: () => Promise<RewriteCompleteSimple | null>
  now: () => number
  /** 磁盘缓存的读（真实现 = cache.ts#readCache）。坏/缺 ⇒ null，不抛。 */
  readCache: (dataRoot: string) => IdeasCachePayload | null
  /** 磁盘缓存的原子写（真实现 = cache.ts#writeCache）。空 items ⇒ 不写，返回 null。 */
  writeCache: (dataRoot: string, payload: IdeasCachePayload) => IdeasCachePayload | null
  /** 素材指纹（真实现 = sources.ts#hashIdeaSources）。 */
  hashSources: (sources: IdeasSources) => string
  /** 后台重算完成后推给渲染端（真实现 = webContents.send('ideas:updated', …)）。 */
  publish: (payload: { items: IdeaCard[] }) => void
  /** 后台队列的调度器（缺省 queueMicrotask；自检注入手动调度器以便确定性等待）。 */
  schedule?: (fn: () => void) => void
}

/** 入参：只认 refresh 一个布尔。 */
function parseRefresh(params: unknown): { refresh: boolean } | null {
  if (params === undefined || params === null) return { refresh: false }
  if (typeof params !== 'object' || Array.isArray(params)) return null
  const raw = (params as { refresh?: unknown }).refresh
  if (raw === undefined) return { refresh: false }
  if (typeof raw !== 'boolean') return null
  return { refresh: raw }
}

/**
 * 纯函数层：一次 `ideas:cards` 调用的完整语义。
 * 顺序刻意是「闸门 → 入参 → dataRoot → 读盘缓存 → 采集 → 指纹」，所以被拒的调用
 * 一次盘都不读、一次模型都不问（§3 的断言就是这么数的）。
 *
 * `cache` 只是「上次落盘内容」的镜像（诊断/自检用），**判定一律看磁盘缓存**。
 */
export function createIdeasCardsService(deps: IdeasServiceDeps, cache: IdeasCache) {
  /**
   * 一次完整生成：采集 → 派生 → 改写 → 过滤 dismissed → 落盘。
   * 返回 `{ items, sourcesHash, locale }`；空结果**不落盘**（返回的 items 是空数组，
   * 调用侧照常回给渲染端，磁盘上上一次的缓存原样保留）。
   * 任何一步抛 ⇒ 异常原样抛给调用方（同步路径回 E_IDEAS_FAILED；后台路径吞掉）。
   */
  async function generate(
    dataRoot: string,
    now: number,
    pre?: { sources: IdeasSources; sourcesHash: string; locale: string },
  ): Promise<{ items: IdeaCard[]; sourcesHash: string; locale: string }> {
    // 调用侧已经采过素材时（refresh:false 的冷启动路径）直接复用，不二次读盘。
    const locale = pre ? pre.locale : safeLocale(deps, dataRoot)
    const sources = pre ? pre.sources : deps.collect(dataRoot)
    const sourcesHash = pre ? pre.sourcesHash : safeHash(deps, sources)
    const previous = safeReadCache(deps, dataRoot)
    const recentIds = previous ? previous.items.map((c) => c.id) : []
    const raw = deps.derive(sources, { locale, recentIds })
    let complete: RewriteCompleteSimple | null = null
    try {
      complete = await deps.completeSimple()
    } catch {
      complete = null
    }
    const rewritten = await deps.rewrite(raw, complete, { locale })

    // 「删掉这条灵感」= 生成卡片这一步就把 dismissed 里的 id 过滤掉（不是渲染端藏）。
    // 落盘/镜像存的都是**过滤后**的 items，所以命中缓存也不会把删掉的卡吐回来。
    const visible = filterDismissed(rewritten, safeDismissed(deps, dataRoot))
    if (visible.length === 0) {
      // 空结果不落盘：上一次的缓存（以及镜像）原样保留。
      return { items: [], sourcesHash, locale }
    }
    const written = safeWriteCache(deps, dataRoot, {
      version: IDEAS_CACHE_VERSION,
      at: now,
      sourcesHash,
      locale,
      items: visible,
    })
    if (written) {
      cache.at = written.at
      cache.items = written.items
    }
    return { items: visible, sourcesHash, locale }
  }

  /** 后台重算队列：单飞 + dirty 合并（§3.3）。`run` 自己吞掉异常 ⇒ 旧缓存不动。 */
  const queue = createRegenerationQueue(async () => {
    let dataRoot = ''
    try {
      dataRoot = readDataRoot(deps)
    } catch {
      dataRoot = ''
    }
    if (!dataRoot) return
    const result = await generate(dataRoot, deps.now())
    // #177：生成结束就**一定**推（空数组也推）。渲染端自己决定：有卡就忽略空推，
    // 本来空着就把 pending 收掉、落到 Empty —— 否则首屏空白会永远停在那儿。
    try {
      deps.publish({ items: result.items })
    } catch {
      /* 推送失败（窗口已关）不影响缓存：下一次打开读盘就是新的。 */
    }
  }, deps.schedule ? { schedule: deps.schedule } : {})

  /**
   * 磁盘缓存 → 真正回给渲染端的 items：**先过一遍 dismissed**。
   *
   * 缓存里存的是「生成那一刻」过滤后的结果；用户之后又删了几张的话，磁盘上那份
   * 还带着它们。命中缓存时再滤一次，才能保证「删掉就再也不出现」。过滤结果为空
   * （整批都被删了）⇒ 空数组（渲染端显空态），**不**去清缓存文件。
   */
  function visibleFromCache(dataRoot: string, items: IdeaCard[]): IdeaCard[] {
    return filterDismissed(Array.isArray(items) ? items : [], safeDismissed(deps, dataRoot))
  }

  /** 排一次后台重算；两次连打由队列合并。返回的 promise 永远不 reject。 */
  function scheduleRegeneration(): void {
    try {
      void queue.request().catch(() => undefined)
    } catch {
      /* 调度器本身抛（极端情况）⇒ 放弃这一轮，下次调用再排。 */
    }
  }

  return async function ideasCards(event: unknown, params: unknown): Promise<Result<IdeasCardsPayload>> {
    try {
      if (!deps.isTrusted(event)) return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')

      const parsed = parseRefresh(params)
      if (!parsed) return failure('拒绝：refresh 参数不合法（必须是布尔）', 'E_INVALID_PARAMS')

      const dataRoot = readDataRoot(deps)
      if (!dataRoot) return failure('灵感数据根目录不可用', 'E_NO_DATAROOT')

      const now = deps.now()

      // refresh:true（重试）—— 这个通道**永远不等模型**：盘上有旧卡就先回旧卡，
      // 没有就回 pending 空白；重算照旧走后台队列（`ideas:updated` 再换卡）。
      if (parsed.refresh) {
        scheduleRegeneration()
        const disk = safeReadCache(deps, dataRoot)
        if (!disk) return success({ items: [], pending: true })
        return success({ items: visibleFromCache(dataRoot, disk.items) })
      }

      // refresh:false —— 读盘优先：先采素材算指纹，再决定要不要问模型。
      const locale = safeLocale(deps, dataRoot)
      const sources = deps.collect(dataRoot)
      const sourcesHash = safeHash(deps, sources)
      const disk = safeReadCache(deps, dataRoot)

      if (!disk) {
        // 冷启动（#177）：**不**再 await generate —— 首屏立刻回空白 + pending，
        // 生成排到后台，好了用 `ideas:updated` 推过来。等待状态就是 `minHeight` 的空白。
        scheduleRegeneration()
        return success({ items: [], pending: true })
      }

      const hashMoved = disk.sourcesHash !== sourcesHash
      const localeMoved = disk.locale !== locale
      const fresh = isFresh(disk, now, IDEAS_CACHE_TTL_MS)
      if (!hashMoved && !localeMoved && fresh) {
        // 数据没变、没过期 ⇒ 秒回，一次模型都不问（§3.3 的核心断言）。
        return success({ items: visibleFromCache(dataRoot, disk.items) })
      }

      // 变了 / 过期了 ⇒ 同一响应先回上一批（stale:true），后台悄悄重算。
      scheduleRegeneration()
      return success({ items: visibleFromCache(dataRoot, disk.items), stale: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), 'E_IDEAS_FAILED')
    }
  }
}

function readDataRoot(deps: IdeasServiceDeps): string {
  try {
    const root = deps.getDataRoot()
    return typeof root === 'string' ? root : ''
  } catch {
    return ''
  }
}

function safeLocale(deps: IdeasServiceDeps, dataRoot: string): string {
  try {
    return deps.getLocale(dataRoot) || 'zh'
  } catch {
    return 'zh'
  }
}

/** 读磁盘缓存：注入实现抛 / 返回脏值 ⇒ null（当作「没有缓存」，走同步生成）。 */
function safeReadCache(deps: IdeasServiceDeps, dataRoot: string): IdeasCachePayload | null {
  try {
    const c = deps.readCache(dataRoot)
    return c && Array.isArray(c.items) && c.items.length > 0 ? c : null
  } catch {
    return null
  }
}

/** 写磁盘缓存：抛（磁盘满 / 权限）⇒ 吞掉（缓存是旁路，不能拖垮一次生成）。 */
function safeWriteCache(
  deps: IdeasServiceDeps,
  dataRoot: string,
  payload: IdeasCachePayload,
): IdeasCachePayload | null {
  try {
    return deps.writeCache(dataRoot, payload)
  } catch {
    return null
  }
}

/** 素材指纹：注入实现抛 / 返回非字符串 ⇒ 空串（等于「和任何缓存都对不上」）。 */
function safeHash(deps: IdeasServiceDeps, sources: IdeasSources): string {
  try {
    const h = deps.hashSources(sources)
    return typeof h === 'string' ? h : ''
  } catch {
    return ''
  }
}

/** 读已删除 id：注入实现抛 / 返回脏值 ⇒ []（不抛，最多多显示一张卡）。 */
function safeDismissed(deps: IdeasServiceDeps, dataRoot: string): string[] {
  try {
    const ids = deps.listDismissed(dataRoot)
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  } catch {
    return []
  }
}

// ── `ideas:dismiss`（写一条 dismissed 记录） ─────────────────────────────

export interface IdeasDismissPayload {
  ok: true
}

/** 入参：只认 `{ id: <非空字符串> }`。 */
function parseDismissId(params: unknown): string | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null
  const raw = (params as { id?: unknown }).id
  if (typeof raw !== 'string') return null
  const id = raw.trim()
  return id.length > 0 ? id : null
}

export interface IdeasDismissDeps {
  isTrusted: (event: unknown) => boolean
  getDataRoot: () => string
  dismiss: (dataRoot: string, id: string) => void
}

/**
 * 纯函数层：一次 `ideas:dismiss` 调用的完整语义。
 * 顺序：闸门 → 入参 → dataRoot → 写盘。写盘抛 ⇒ ok:false（渲染端据此回滚乐观更新）。
 * 写盘后**不清内存缓存**：`ideas:cards` 的过滤发生在生成那一步，下一次 refresh 自然
 * 就不含这张卡了（缓存里存的是过滤后的 items，不会把删掉的卡吐回来）。
 */
export function createIdeasDismissService(deps: IdeasDismissDeps) {
  return async function ideasDismiss(event: unknown, params: unknown): Promise<Result<IdeasDismissPayload>> {
    try {
      if (!deps.isTrusted(event)) return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      const id = parseDismissId(params)
      if (!id) return failure('拒绝：id 不合法（必须是非空字符串）', 'E_INVALID_PARAMS')
      let dataRoot = ''
      try {
        dataRoot = deps.getDataRoot()
      } catch {
        dataRoot = ''
      }
      if (typeof dataRoot !== 'string' || !dataRoot) return failure('灵感数据根目录不可用', 'E_NO_DATAROOT')
      deps.dismiss(dataRoot, id)
      return success({ ok: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), 'E_IDEAS_DISMISS_FAILED')
    }
  }
}

// ── 真实依赖装配（唯一碰 electron 的地方在上面 import；这里都是普通函数） ──────

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootOverride: (() => string) | undefined

/** 生产用的一次性 completion：复用 refineOnce 那条既有链路（拿不到就 null）。 */
async function realCompleteSimple(): Promise<RewriteCompleteSimple | null> {
  try {
    const mod = await import('../agent/refineOnceLlm')
    return (await mod.makeRefineCompleteSimple()) as RewriteCompleteSimple | null
  } catch {
    return null
  }
}

/**
 * 注册 `ideas:cards`。父侧在 whenReady 里挨着 registerActivityIpc 调用：
 *
 *   registerIdeasIpc(() => mainWindow)
 *
 * 可选的第二参只是为了让 selfcheck / 未来换 dataRoot 来源能注入；生产不传时走
 * settings/store 的 getDataRoot()（和其它 IPC 同一个 dataRoot）。
 *
 * 后台重算完成后主进程会往渲染端推 `ideas:updated`（`{items}`）；preload 的
 * `onIdeasUpdated(cb)` 与渲染端订阅是 §3.3 的「静默换卡」链路。
 */
export function registerIdeasIpc(
  getMainWindow: () => BrowserWindow | null,
  getDataRoot?: () => string,
): void {
  getMainWindowFn = getMainWindow
  getDataRootOverride = getDataRoot

  const service = createIdeasCardsService(
    {
      isTrusted: (event) => {
        const e = (event ?? {}) as { senderFrame?: unknown; sender?: unknown }
        return isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)
      },
      getDataRoot: () => getDataRootOverride?.() ?? defaultDataRoot(),
      getLocale: (dataRoot) => readUiLocale(dataRoot),
      collect: (dataRoot) => collectIdeaSources(dataRoot),
      derive: (sources, opts) => deriveIdeas(sources, opts),
      rewrite: (raw, complete, opts) => rewriteIdeas(raw, complete, opts),
      listDismissed: (dataRoot) => listDismissed(dataRoot),
      completeSimple: realCompleteSimple,
      now: () => Date.now(),
      readCache: (dataRoot) => readIdeasCache(dataRoot),
      writeCache: (dataRoot, payload) => writeIdeasCache(dataRoot, payload),
      hashSources: (sources) => hashIdeaSources(sources),
      // main → renderer 单向推送：后台重算完成后页面静默换卡（preload 的
      // `onIdeasUpdated` 就挂在这一条上）。窗口没了就一个字节都不发。
      publish: (payload) => {
        try {
          const win = getMainWindowFn?.()
          if (!win || win.isDestroyed?.()) return
          win.webContents.send('ideas:updated', payload)
        } catch {
          /* 推送失败不影响缓存：下一次打开读盘就是新的。 */
        }
      },
    },
    createIdeasCache(),
  )

  const dismissService = createIdeasDismissService({
    isTrusted: (event) => {
      const e = (event ?? {}) as { senderFrame?: unknown; sender?: unknown }
      return isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)
    },
    getDataRoot: () => getDataRootOverride?.() ?? defaultDataRoot(),
    dismiss: (dataRoot, id) => dismissIdea(dataRoot, id),
  })

  ipcMain.handle('ideas:cards', service)
  ipcMain.handle('ideas:dismiss', dismissService)
}

/** settings/store 的 dataRoot（取不到/抛 ⇒ 空串，调用侧回 E_NO_DATAROOT）。 */
function defaultDataRoot(): string {
  try {
    const root = settingsDataRoot()
    return typeof root === 'string' ? root : ''
  } catch {
    return ''
  }
}
