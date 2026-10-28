/**
 * notify/backgroundNotice.ts — QA-1026 §6：**后台跑完的 run** 发一条系统通知。
 *
 * 现状：`agent/proactive/deliver.ts` 已经有原生通知，但 automation / scheduled run
 * 跑完什么都不发（grep：main 里唯一的 `Notification` 就是 proactive 的）。用户把
 * 窗口最小化/切走后，定时任务跑完只能靠自己回来看。
 *
 * 本模块只做三件事，且三件事都**永不抛**：
 *   1. 判断「该不该打扰」：窗口在前台 ⇒ 不发（用户正看着，通知是噪音）；
 *   2. 去重：同一个 session + 同一个 turn 在 5 s 内只发一条（done 与 error 的
 *      双路径、重入的 emit 都只算一条）；
 *   3. 发通知：`new Notification({ title, body })` 走 **动态** `import('electron')`
 *      （与 `proactive/deliver.ts#createElectronDeliverDeps` 同一模式，§0 规则 5：
 *      本文件必须能在 plain node 里被 selfcheck import，所以**不许**静态 import
 *      electron）。`click` → 主窗 `show()` + `focus()` + 主进程 → 渲染端
 *      `agent:runNotice:open` `{ sessionId }`。
 *
 * 依赖全注入（`isWindowFocused` / `getWindow` / `locale` / `loadNotification` /
 * `now` / `warn`），所以 `notify/backgroundNotice.selfcheck.mjs` 用 spy ctor 就能打
 * 全部断言，一个 electron 都不需要加载。
 *
 * 「通知不可用」（Linux 没 dbus、macOS 没授权、用户关了系统通知）是**常态**而非
 * 错误 —— `Notification.isSupported() === false` 只是静默降级（`reason:'unsupported'`）。
 */

/** main → renderer：通知被点了 / 要跳到那个 session。新 channel（main 里没有同名项）。 */
export const RUN_NOTICE_CHANNEL = 'agent:runNotice:open'

/** 同一 session + turn 的去重窗口（毫秒）。 */
export const RUN_NOTICE_DEDUPE_MS = 5_000

/** automation pack 的 caller slug（agentIpc 用它判断「后台 run」）。 */
export const AUTOMATION_CALLER_SLUG = 'automation'

export type NoticeLocale = 'zh' | 'en'

/** `notifyRunDone` 的入参。`turnId` 是可选加项：不给就退化成「按标题去重」。 */
export interface RunDoneNoticeInput {
  sessionId: string
  /** 人话标题（会话标题，取不到时是 goal 的截断）。 */
  title: string
  ok: boolean
  /** run/turn 身份（agentIpc 传 runId），用于 5 s 去重。 */
  turnId?: string
  /**
   * #183 — proactive 的**静默约定**：这次 run 不值得打扰（末条 assistant 文本
   * trim 后为空或等于哨兵 `SILENT`）。为 true 时只记 `reason:'silent'`，
   * **不构造、不 show** 任何 Notification，也**不碰** 5 s 去重表（静默不是“已经
   * 通知过”，同一 turn 之后的非静默调用仍然要能响）。默认不抑制。
   */
  silent?: boolean
}

/** 最小的窗口能力面（真 Electron BrowserWindow 结构上满足它）。 */
export interface NoticeWindowLike {
  isDestroyed?: () => boolean
  isFocused?: () => boolean
  show?: () => void
  focus?: () => void
  webContents?: { send?: (channel: string, payload: unknown) => void }
}

/** Electron `Notification` 实例的最小面。 */
export interface NotificationLike {
  on: (event: string, cb: () => void) => void
  show: () => void
}

/** Electron `Notification` 构造器的最小面（含可选 static `isSupported`）。 */
export type NotificationCtor = (new (opts: { title: string; body: string }) => NotificationLike) & {
  isSupported?: () => boolean
}

/** 动态加载 Notification 构造器的注入点（自检传 spy，生产传默认实现）。 */
export type NotificationLoader = () => Promise<NotificationCtor | undefined>

export interface BackgroundNotifierDeps {
  /** 主窗是否在前台；缺省读 `getWindow()` 的 `isFocused()`，都没有 ⇒ 不在前台。 */
  isWindowFocused?: () => boolean
  /**
   * 主窗 getter（点击后 show + focus + 发 IPC 都靠它）。刻意收 `unknown`：
   * 真 Electron `BrowserWindow` 与自检里的哑对象都直接传进来，内部按需窄化。
   */
  getWindow?: () => unknown
  /** UI 语言：字符串或 getter（缺省 'zh'；'zh*' ⇒ zh，其余 ⇒ en）。 */
  locale?: string | (() => string)
  /**
   * 平台（默认 `process.platform`）。只用来给 darwin 打诊断标记：见
   * `RunNoticeResult.degraded`。刻意是**字符串注入**而不是 `describe()` 回调 ——
   * 本文件不许碰 electron（§0 规则 5，plain node 自检要能 import）。
   */
  platform?: string
  /** 动态 import('electron') 的替代（自检注入 spy ctor）。 */
  loadNotification?: NotificationLoader
  /** 时钟（自检推进时间验证 5 s 去重）。 */
  now?: () => number
  /** 诊断日志（默认 console.warn；自检收集它证明「只 warn 不 throw」）。 */
  warn?: (message: string, detail?: unknown) => void
}

export type RunNoticeSkipReason =
  | 'invalid'
  | 'silent'
  | 'focused'
  | 'deduped'
  | 'unsupported'
  | 'unavailable'
  | 'error'

export interface RunNoticeResult {
  notified: boolean
  reason?: RunNoticeSkipReason
  /**
   * darwin 特有（QA-1028 §6 / #186-6）：macOS 上「构造 + `show()` 返回」**不等于**
   * 「用户看到了」。签名不绑 bundle id 的包（ad-hoc `Identifier=Electron`）会被
   * usernotificationsd 异步静默丢弃，且没有任何回执可查。所以 darwin 上发了通知也
   * 标 `degraded: true`，别让调用方/日志把 `notified:true` 读成已送达。
   * 其它平台不带这个键（结果形状与以前逐字节相同）。
   */
  degraded?: boolean
}

/** darwin 诊断 warn 的文案（只 warn 一次/进程，见 `darwinWarned`）。 */
export const DARWIN_NOTICE_WARN =
  '[notice] darwin: Notification Center may drop unsigned/ad-hoc app notifications'

/**
 * `DARWIN_NOTICE_WARN` 的进程级限流标志。darwin 每次通知都刷同一行会把日志淹掉，
 * 而这条信息的价值在「第一次」——它解释了为什么用户看不到 toast。
 */
let darwinWarned = false

/**
 * 主进程 copy 表（zh 默认 / en）。与 `pluginHost/pluginErrors.ts#PLUGIN_ERR_ZH`
 * 同一做法：主进程侧的字符串在这里集中，渲染端的 JSX 走 `t(locale, key)`。
 * 品牌名允许出现在 host copy 里（§6 的「不许写 Fatiao」只约束 plugin pack copy）。
 */
export const RUN_NOTICE_COPY: Record<
  NoticeLocale,
  { doneTitle: string; doneBody: string; failTitle: string; failBody: string; untitled: string }
> = {
  zh: {
    doneTitle: '任务完成',
    doneBody: '「{title}」已完成，点击查看',
    failTitle: '任务失败',
    failBody: '「{title}」执行失败，点击查看',
    untitled: '后台任务',
  },
  en: {
    doneTitle: 'Task finished',
    doneBody: '"{title}" finished — click to view',
    failTitle: 'Task failed',
    failBody: '"{title}" failed — click to view',
    untitled: 'Background task',
  },
}

/** 通知里标题的最大长度（系统通知本身会截断，这里先截，保证 body 可读）。 */
const NOTICE_TITLE_MAX = 80

/** 归一化 UI locale：'zh*' ⇒ zh，空 ⇒ zh（产品默认中文），其余 ⇒ en。 */
export function noticeLocaleOf(raw: unknown): NoticeLocale {
  const l = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!l) return 'zh'
  return l.startsWith('zh') ? 'zh' : 'en'
}

/**
 * 纯函数：run 结束 → `{ title, body }`。zh/en 由 UI locale 决定；空标题退到
 * 「后台任务 / Background task」；标题截到 80 字符（含省略号语义的简单截断）。
 */
export function buildRunDoneNotice(
  input: Pick<RunDoneNoticeInput, 'title' | 'ok'>,
  locale: string = 'zh',
): { title: string; body: string; locale: NoticeLocale } {
  const loc = noticeLocaleOf(locale)
  const copy = RUN_NOTICE_COPY[loc]
  const raw = typeof input?.title === 'string' ? input.title.trim() : ''
  const short = raw ? (raw.length > NOTICE_TITLE_MAX ? `${raw.slice(0, NOTICE_TITLE_MAX - 1)}…` : raw) : copy.untitled
  const ok = input?.ok !== false
  return {
    title: ok ? copy.doneTitle : copy.failTitle,
    body: (ok ? copy.doneBody : copy.failBody).replace('{title}', short),
    locale: loc,
  }
}

/**
 * 生产环境默认的 Notification 加载器：**动态** `import('electron')`。
 *
 * 与 `proactive/deliver.ts` 同一个理由：本文件也被 plain-node selfcheck import，
 * 静态 import electron 会让它在普通 node 里直接炸（§0 规则 5）。
 */
async function defaultLoadNotification(): Promise<NotificationCtor | undefined> {
  const electron = await import('electron')
  const ctor = (electron as { Notification?: unknown }).Notification
  return typeof ctor === 'function' ? (ctor as NotificationCtor) : undefined
}

/**
 * 纯函数：「这次 run 是后台 run 吗？」—— 后台 = automation 起的（定时任务，用户
 * 根本不在场）或主窗不在前台（用户在别的窗口里，看着它也等于没看）。
 *
 * `agentIpc` 的 run-completion hook 直接调它，把「该不该打扰」的政策留在本模块，
 * 而不是写死在 1000 行的 IPC 文件里（自检可以逐个 case 打）。
 */
export function isBackgroundRun(input: {
  callerSlug?: string | null
  windowFocused: boolean
}): boolean {
  if (input.callerSlug === AUTOMATION_CALLER_SLUG) return true
  return input.windowFocused !== true
}

/** 去重 key：session + turn（无 turnId 时退化成 session + 标题）。 */
function dedupeKeyOf(input: RunDoneNoticeInput): string {
  const turn = typeof input.turnId === 'string' && input.turnId ? input.turnId : `t:${input.title}`
  return `${input.sessionId}\u0000${turn}`
}

export interface BackgroundNotifier {
  /** 后台 run 跑完：该打扰就发一条；**永不抛**（返回结构化结果便于诊断/自检）。 */
  notifyRunDone: (input: RunDoneNoticeInput) => Promise<RunNoticeResult>
  /** 自检/诊断用：当前 UI locale 解析结果。 */
  locale: () => NoticeLocale
}

/**
 * 造一个 notifier。所有依赖可注入（见 `BackgroundNotifierDeps`）。
 *
 * 顺序是刻意的：**先闸门、后加载 electron** —— 窗口在前台或 5 s 内重复时，
 * 连 `import('electron')` 都不发生（自检用一个会 throw 的 loader 就能证明）。
 */
export function createBackgroundNotifier(deps: BackgroundNotifierDeps = {}): BackgroundNotifier {
  const now = deps.now ?? (() => Date.now())
  const platform = typeof deps.platform === 'string' && deps.platform ? deps.platform : process.platform
  const warn =
    deps.warn ??
    ((message: string, detail?: unknown) => console.warn(message, detail === undefined ? '' : detail))
  /** key → 上次真正发出的时间戳。只保留一个去重窗口内的条目。 */
  const lastFiredAt = new Map<string, number>()
  let ctorPromise: Promise<NotificationCtor | undefined> | null = null

  const localeNow = (): NoticeLocale => {
    const raw = typeof deps.locale === 'function' ? deps.locale() : deps.locale
    return noticeLocaleOf(raw)
  }

  const loadCtor = (): Promise<NotificationCtor | undefined> => {
    if (ctorPromise) return ctorPromise
    const loader = deps.loadNotification ?? defaultLoadNotification
    ctorPromise = Promise.resolve()
      .then(() => loader())
      .catch((err: unknown) => {
        warn('[notice] Notification loader failed:', err instanceof Error ? err.message : String(err))
        return undefined
      })
    return ctorPromise
  }

  const currentWindow = (): NoticeWindowLike | null => {
    try {
      const raw = deps.getWindow?.()
      return raw && typeof raw === 'object' ? (raw as NoticeWindowLike) : null
    } catch {
      return null
    }
  }

  const isFocused = (): boolean => {
    try {
      if (typeof deps.isWindowFocused === 'function') return deps.isWindowFocused() === true
      const win = currentWindow()
      if (win && typeof win.isFocused === 'function') return win.isFocused() === true
    } catch {
      /* 窗口已经没了：当作不在前台（交给上层决定不发/发） */
    }
    return false
  }

  /** 点击：show + focus，然后把 sessionId 发给渲染端。整段都能失败（脱窗）。 */
  const openSession = (sessionId: string): void => {
    let win: NoticeWindowLike | null = null
    try {
      win = currentWindow()
      if (win && typeof win.isDestroyed === 'function' && win.isDestroyed()) win = null
      if (win) {
        win.show?.()
        win.focus?.()
      }
    } catch {
      /* 窗口已经没了：点击只剩 IPC 的意义 */
    }
    try {
      win?.webContents?.send?.(RUN_NOTICE_CHANNEL, { sessionId })
    } catch (err) {
      warn('[notice] open-send failed:', err instanceof Error ? err.message : String(err))
    }
  }

  const notifyRunDone = async (input: RunDoneNoticeInput): Promise<RunNoticeResult> => {
    try {
      if (!input || typeof input.sessionId !== 'string' || !input.sessionId) {
        return { notified: false, reason: 'invalid' }
      }
      // ⓪ 静默闸门（#183）：调用方已经判定“没有值得打扰的内容” ⇒ 连去重表都不写。
      if (input.silent === true) return { notified: false, reason: 'silent' }
      // ① 前台闸门：用户正看着这个窗口 ⇒ 不打扰。
      if (isFocused()) return { notified: false, reason: 'focused' }
      // ② 去重闸门：同一 session+turn 5 s 内只发一条。
      const key = dedupeKeyOf(input)
      const ts = now()
      const prev = lastFiredAt.get(key)
      if (typeof prev === 'number' && ts - prev < RUN_NOTICE_DEDUPE_MS) {
        return { notified: false, reason: 'deduped' }
      }
      // ③ 才开始碰 electron。
      const NotificationCtor = await loadCtor()
      if (typeof NotificationCtor !== 'function') return { notified: false, reason: 'unavailable' }
      const supported = (NotificationCtor as { isSupported?: () => boolean }).isSupported
      if (typeof supported === 'function' && supported() === false) {
        return { notified: false, reason: 'unsupported' }
      }
      const copy = buildRunDoneNotice(input, localeNow())
      const n = new NotificationCtor({ title: copy.title, body: copy.body })
      n.on('click', () => openSession(input.sessionId))
      n.show()
      lastFiredAt.set(key, ts)
      // 顺手清理窗口外的条目（长跑进程里 Map 不能无限长）。
      for (const [k, at] of lastFiredAt) {
        if (ts - at >= RUN_NOTICE_DEDUPE_MS) lastFiredAt.delete(k)
      }
      // darwin：发了不等于送达（未签名/ad-hoc 包会被系统静默丢弃）。只诊断、不抛。
      if (platform === 'darwin') {
        if (!darwinWarned) {
          darwinWarned = true
          warn(DARWIN_NOTICE_WARN)
        }
        return { notified: true, degraded: true }
      }
      return { notified: true }
    } catch (err) {
      warn('[notice] background run notice failed:', err instanceof Error ? err.message : String(err))
      return { notified: false, reason: 'error' }
    }
  }

  return { notifyRunDone, locale: localeNow }
}
