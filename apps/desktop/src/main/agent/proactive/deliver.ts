/**
 * deliver.ts — #165 主动消息的**投递**（主 chat 落盘 + 渲染端推送 + 系统通知）。
 *
 * 一条主动消息三处齐发（plan §3.5 的 (a)(b)(c)，顺序固定）：
 *   (a) `appendUiEvent('main','msg', id, { role:'assistant', content: body, proactive:true,
 *       title, evidence, reason })` —— 投影已经允许把 ui-event 合成一条 `assistant`
 *       行（`packages/shared/src/sessionProjection.ts` 的 `ALLOWED_SYNTH_ROLES`），
 *       所以重启后消息仍在主 chat 里，不是「弹一下就没」。
 *   (b) `webContents.send('agent:proactive', msg)` —— 活着的窗口立刻看到。
 *   (c) `new Notification({ title, body })`，`click` → `show()` + `focus()` +
 *       `webContents.send('agent:proactive:open', { id })`。**这就是「打扰」**，
 *       用户决定要它（默认开）。
 *
 * 硬约束：**永不抛**。三处任一失败都只降级（`uiEvent:false` / `ipc:false` /
 * `notification:false`），因为「通知不可用」（Linux 无 dbus、macOS 没授权、
 * 系统关了通知）是常态而不是错误 —— 静默降级，绝不把一次主动消息变成一次崩溃
 * 或一次 console 红字刷屏。
 *
 * 本文件**不静态 import electron**（§0 规则 5）：`agent/proactive/tick.selfcheck.mjs`
 * 用 plain node 打 tick，而 tick 静态 import 本文件。真的 Electron 依赖在
 * `createElectronDeliverDeps()` 里**动态** import，只有父侧接线（真跑 app）时才会加载。
 */
import type { ProactiveReason } from './judgePrompt'

/** 主 chat 的固定会话 id（与 renderer `state/mainChat.ts#MAIN_CHAT_ID` 同值）。 */
export const PROACTIVE_SESSION_ID = 'main'
/** main → renderer：新消息。与 `preload/index.ts#onProactive` 同一个 channel。 */
export const PROACTIVE_CHANNEL = 'agent:proactive'
/** main → renderer：通知被点了 / 要跳到那条消息。与 `onProactiveOpen` 同一个 channel。 */
export const PROACTIVE_OPEN_CHANNEL = 'agent:proactive:open'

/** §1 的证据形状（`kind` 五选一，`id` + 可读 `label`）。 */
export type ProactiveEvidenceKind = 'session' | 'artifact' | 'run' | 'kb' | 'plugin'

export interface ProactiveEvidence {
  kind: ProactiveEvidenceKind
  id: string
  label: string
}

/** §1 的 `agent:proactive` payload（main → renderer）。字段顺序与形状冻结。 */
export interface ProactiveMessage {
  id: string
  sessionId: string
  title: string
  body: string
  reason: ProactiveReason
  evidence: ProactiveEvidence[]
  at: number
}

/** 投递结果（自检直接数这三个布尔，也用于诊断）。 */
export interface DeliverReport {
  uiEvent: boolean
  ipc: boolean
  notification: boolean
}

/**
 * 投递依赖。全部注入是为了让 `tick.selfcheck.mjs` 能用 spy 计数
 * （零 ui-event / 零 IPC / 零通知 = 静默路径的证据），而不是起一个 Electron。
 */
export interface DeliverDeps {
  /** `session/uiEvents.ts#appendUiEvent`；缺省 = 跳过落盘（自检） */
  appendUiEvent?: (
    sessionId: string,
    kind: 'msg' | 'ask' | 'title' | 'meta',
    id: string,
    patch: Record<string, unknown>,
  ) => unknown
  /** `mainWindow.webContents.send`；缺省 = 跳过推送 */
  send?: (channel: string, payload: unknown) => void
  /** 发系统通知；缺省 = 不发（通知不可用的等价路径） */
  notify?: (input: { title: string; body: string; onClick: () => void }) => void
  /** 诊断日志（默认 console.warn）；自检收集它来断言「只 warn 不 throw」 */
  warn?: (message: string, detail?: unknown) => void
}

/** 证据清洗：只留合法 kind、非空 id，并按 (kind,id) 去重；最多 `max` 条。 */
export function normalizeEvidence(raw: unknown, max = 5): ProactiveEvidence[] {
  const allowed: ProactiveEvidenceKind[] = ['session', 'artifact', 'run', 'kb', 'plugin']
  if (!Array.isArray(raw)) return []
  const out: ProactiveEvidence[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= max) break
    if (item === null || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const kind = typeof o.kind === 'string' ? (o.kind as ProactiveEvidenceKind) : null
    if (!kind || !allowed.includes(kind)) continue
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    if (!id) continue
    const key = `${kind}:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    const label = typeof o.label === 'string' && o.label.trim() !== '' ? o.label.trim() : id
    out.push({ kind, id, label: label.slice(0, 200) })
  }
  return out
}

/**
 * 纯函数：把裁判结果包成 §1 的 payload。标题/正文在这里再截一次（judge 已截，
 * 但 deliver 也可能被别处调用），`sessionId` 恒为 `main`，`evidence` 过清洗。
 */
export function buildProactiveMessage(input: {
  id: string
  title: string
  body: string
  reason: ProactiveReason
  evidence?: unknown
  at?: number
}): ProactiveMessage {
  return {
    id: input.id,
    sessionId: PROACTIVE_SESSION_ID,
    title: input.title.slice(0, 200),
    body: input.body,
    reason: input.reason,
    evidence: normalizeEvidence(input.evidence),
    at: typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now(),
  }
}

/** ui-event 的 patch：只放投影认识的键（role/content 是合成消息的最小集）。 */
export function buildUiEventPatch(msg: ProactiveMessage): Record<string, unknown> {
  return {
    role: 'assistant',
    content: msg.body,
    proactive: true,
    proactiveTitle: msg.title,
    proactiveReason: msg.reason,
    evidence: msg.evidence,
    createdAt: msg.at,
  }
}

/**
 * 投递一条消息。**永不抛**：每一步独立 try/catch，失败只记 warn + 布尔位。
 */
export function deliverProactive(msg: ProactiveMessage, deps: DeliverDeps = {}): DeliverReport {
  const warn = deps.warn ?? ((m: string, d?: unknown) => console.warn(m, d ?? ''))
  const report: DeliverReport = { uiEvent: false, ipc: false, notification: false }

  // (a) 主 chat 落盘（重启后仍在）。jail 拒绝（主 chat 还没建目录）只降级。
  if (typeof deps.appendUiEvent === 'function') {
    try {
      const res = deps.appendUiEvent(PROACTIVE_SESSION_ID, 'msg', msg.id, buildUiEventPatch(msg))
      // appendUiEvent 的返回是 { ok:boolean, message?:string }；别把 ok:undefined 当失败。
      const ok = (res as { ok?: boolean } | undefined)?.ok
      report.uiEvent = ok !== false
      if (ok === false) {
        warn('[proactive] ui-event append rejected:', (res as { message?: string } | undefined)?.message)
      }
    } catch (err) {
      warn('[proactive] ui-event append failed:', err instanceof Error ? err.message : String(err))
    }
  }

  // (b) 渲染端推送。
  if (typeof deps.send === 'function') {
    try {
      deps.send(PROACTIVE_CHANNEL, msg)
      report.ipc = true
    } catch (err) {
      warn('[proactive] renderer send failed:', err instanceof Error ? err.message : String(err))
    }
  }

  // (c) 系统通知。不可用 / 被拒 = 常态，静默降级。
  if (typeof deps.notify === 'function') {
    try {
      deps.notify({
        title: msg.title,
        body: msg.body,
        onClick: () => {
          // 点击才发 open 事件；发送失败也不许抛（这一步已经脱离投递路径）。
          try {
            deps.send?.(PROACTIVE_OPEN_CHANNEL, { id: msg.id })
          } catch (err) {
            warn('[proactive] open-send failed:', err instanceof Error ? err.message : String(err))
          }
        },
      })
      report.notification = true
    } catch (err) {
      warn('[proactive] notification unavailable:', err instanceof Error ? err.message : String(err))
    }
  }

  return report
}

/** 最小的窗口能力面（真 Electron BrowserWindow 结构上满足它）。 */
export interface ProactiveWindowLike {
  isDestroyed?: () => boolean
  show?: () => void
  focus?: () => void
  webContents?: { send?: (channel: string, payload: unknown) => void }
}

/**
 * 生产环境用的投递依赖：动态拿 Electron（Notification）+ 主窗口 + 真的
 * `appendUiEvent`。任何一环缺失都退化成「少发一处」，绝不抛。
 *
 * 父侧接线只需要 `createElectronDeliverDeps(() => mainWindow)` 传给
 * `createProactiveTick`（见调用处）。
 */
export async function createElectronDeliverDeps(
  getMainWindow: () => ProactiveWindowLike | null | undefined,
): Promise<DeliverDeps> {
  const deps: DeliverDeps = {}
  try {
    const { appendUiEvent } = await import('../../session/uiEvents')
    deps.appendUiEvent = (sessionId, kind, id, patch) => appendUiEvent(sessionId, kind, id, patch)
  } catch (err) {
    console.warn('[proactive] uiEvents unavailable:', err instanceof Error ? err.message : String(err))
  }
  deps.send = (channel, payload) => {
    const win = getMainWindow()
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return
    win.webContents?.send?.(channel, payload)
  }
  try {
    const electron = await import('electron')
    const NotificationCtor = (electron as { Notification?: unknown }).Notification as
      | (new (opts: { title: string; body: string }) => {
          on: (event: string, cb: () => void) => void
          show: () => void
        })
      | undefined
    if (typeof NotificationCtor === 'function') {
      deps.notify = ({ title, body, onClick }) => {
        // `isSupported()` 在 Linux（无通知服务）会返回 false —— 静默降级。
        const supported = (NotificationCtor as unknown as { isSupported?: () => boolean }).isSupported
        if (typeof supported === 'function' && supported() === false) return
        const n = new NotificationCtor({ title, body })
        n.on('click', () => {
          try {
            const win = getMainWindow()
            if (win && (typeof win.isDestroyed !== 'function' || !win.isDestroyed())) {
              win.show?.()
              win.focus?.()
            }
          } catch {
            /* 窗口已经没了：点击只剩 open 事件的意义 */
          }
          onClick()
        })
        n.show()
      }
    }
  } catch (err) {
    console.warn('[proactive] Notification unavailable:', err instanceof Error ? err.message : String(err))
  }
  return deps
}

/**
 * digest 证据 → §1 证据。入参见宽到 `{kind,id,label?}`：tick 的证据既可能来自
 * `DigestEvidence`（本地四类），也可能来自裁判工具参数里点名的行（含 kb/plugin）。
 * 合法性由 `normalizeEvidence` 的白名单统一把关。
 */
export function toProactiveEvidence(
  rows: Array<{ kind: string; id: string; label?: string }> | undefined,
): ProactiveEvidence[] {
  return normalizeEvidence(
    (rows ?? []).map((row) => ({ kind: row.kind, id: row.id, label: row.label ?? row.id })),
  )
}
