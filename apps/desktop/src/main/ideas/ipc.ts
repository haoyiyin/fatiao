/**
 * ipc.ts — #169 灵感页的两个通道：`ideas:cards`（只读 + 5 分钟内存缓存）与
 * `ideas:dismiss`（写一条 dismissed 记录；写盘实现在 ./dismissed.ts）。
 *
 * 照 activityIpc.ts / sessionIpc.ts 的既有约定：async handle + `Result` 信封 +
 * `isTrustedSender` 闸门 + try/catch 兜底 —— 渲染端**永远**拿到一个可判定的信封，
 * 不会收到 rejected promise。
 *
 * 分两层，目的是让 §4 的「纯函数层」门能在普通 node 里打：
 *   `createIdeasCardsService(deps)` —— 纯逻辑（闸门 → 缓存 → 采素材 → 派生 → 改写），
 *   所有外部能力（dataRoot / 时间 / completeSimple / sender 判定）都是注入的。
 *   `registerIdeasIpc(getMainWindow)` —— 薄壳，只把 ipcMain.handle 接到上面那层。
 *
 * 缓存语义（§4）：命中即返回上次的 `items`，**完全不碰** sources / LLM；
 * `refresh:true` 一定重算。TTL 5 分钟，进程内（不落盘、不跨重启）。
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { isTrustedSender } from '../ipcSender'
import { getDataRoot as settingsDataRoot } from '../settings/store'
import { collectIdeaSources, readUiLocale, type IdeasSources } from './sources'
import { deriveIdeas, type IdeaCard, type RawIdea } from './rules'
import { rewriteIdeas, type RewriteCompleteSimple } from './rewrite'
import { dismissIdea, filterDismissed, listDismissed } from './dismissed'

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

/** §4：5 分钟内存缓存。 */
export const IDEAS_CACHE_TTL_MS = 5 * 60 * 1000

export interface IdeasCardsPayload {
  items: IdeaCard[]
}

/** 缓存槽（注入，所以 selfcheck 能反复用同一份实例打命中/失效）。 */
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
  derive: (sources: IdeasSources, opts: { locale: string }) => RawIdea[]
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
 * 顺序刻意是「闸门 → 入参 → dataRoot → 缓存 → 采集」，所以被拒/缓存命中的调用
 * 一次盘都不读、一次模型都不问（§4 的缓存断言就是这么数的）。
 */
export function createIdeasCardsService(deps: IdeasServiceDeps, cache: IdeasCache) {
  return async function ideasCards(event: unknown, params: unknown): Promise<Result<IdeasCardsPayload>> {
    try {
      if (!deps.isTrusted(event)) return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')

      const parsed = parseRefresh(params)
      if (!parsed) return failure('拒绝：refresh 参数不合法（必须是布尔）', 'E_INVALID_PARAMS')

      const dataRoot = readDataRoot(deps)
      if (!dataRoot) return failure('灵感数据根目录不可用', 'E_NO_DATAROOT')

      const now = deps.now()
      if (!parsed.refresh && cache.at > 0 && now - cache.at < IDEAS_CACHE_TTL_MS && cache.items.length > 0) {
        return success({ items: cache.items })
      }

      const locale = safeLocale(deps, dataRoot)
      const sources = deps.collect(dataRoot)
      const raw = deps.derive(sources, { locale })
      let complete: RewriteCompleteSimple | null = null
      try {
        complete = await deps.completeSimple()
      } catch {
        complete = null
      }
      const items = await deps.rewrite(raw, complete, { locale })

      // 「删掉这条灵感」= 生成卡片这一步就把 dismissed 里的 id 过滤掉（不是渲染端藏）。
      // 缓存槽存的是**过滤后**的 items，所以删完再命中缓存也不会把删掉的卡吐回来。
      // 读 dismissed 失败 ⇒ safeDismissed() 返回 []（多显示一张卡，不会白屏）。
      const visible = filterDismissed(items, safeDismissed(deps, dataRoot))

      // 空结果不该被缓存成 5 分钟的空屏：只有非空才写缓存槽。
      if (visible.length > 0) {
        cache.at = now
        cache.items = visible
      } else {
        cache.at = 0
        cache.items = []
      }
      return success({ items: visible })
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
