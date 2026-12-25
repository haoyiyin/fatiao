import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import React from 'react'
import { Alert } from 'antd'
// #157: load-time ghost-card reconciliation (one `artifact:list` per session, never per card).
import { useSession, artifactListIds, staleArtifactIds } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { HeroHeatmap } from './HeroHeatmap'
import MessageBubble from './MessageBubble'
import { isBalanceErrorRow, isRetryableErrorRow, retryTargetText } from './errorRetry'
// #203：时间间隔分隔条（纯函数，固定 now 在 selfcheck 里跑）。
import { shouldShowGapBetween, gapDividerParts, gapDividerAbsolute } from './gapTimestamps'
import {
  nextStickStateOnScroll,
  shouldDetachOnTouchMove,
  shouldDetachOnWheel,
  REATTACH_BOTTOM_PX
} from './stickToBottom'
import { ToolCallRow } from './StreamRows'
import A2aTraceRow from '../bots/A2aTraceRow'
import { isA2aToolName, matchA2aTurnTraces } from '../bots/a2aTurnTraces'
import ArtifactChatCard from './ArtifactChatCard'
import { buildTurnProcessLayout, derivePreFirstTokenHint, shouldShowPreFirstTokenPending } from './turnProcessRailModel'
import { TurnProcessRail } from './TurnProcessRail'
import type { Session, KBTextSegment } from '../types/session'
import { messageCardIds, uniqueArtifactIds, isUserUploadArtifact } from '../state/sessionHistory'
import {
  clearMessageJump,
  messageDataSelector,
  pendingMessageJump,
  subscribeMessageJump,
  MESSAGE_JUMP_HIGHLIGHT_MS,
} from './messageJump'

/**
 * 会话首行时间戳（user item #11，2026-10-27）。
 *
 * 侧栏行不再显示时间（只剩标题），时间挂到 transcript 的第一行、居中。
 * 取的是**第一条消息**的时间，不是会话创建时间 —— 用户口径：`Oct 16 at 20:04`
 * 应该是「这个会话真正开始对话的时刻」。只有消息没带时间戳时才退回会话
 * `createdAt`（老盘上回灌的历史行可能缺字段）。
 *
 * 两个纯函数放在组件外，`chat/sessionTimeHeader.selfcheck.mjs` 从源码里抠出来
 * 在假时间戳上跑，不需要渲染 React。
 */
export function sessionStartedAtTs(session: {
  createdAt: number
  messages?: Array<{ createdAt?: number }>
}): number {
  const first = session.messages?.[0]
  const ts = first?.createdAt
  return typeof ts === 'number' && ts > 0 ? ts : session.createdAt
}

export function sessionStartedAtParts(ts: number, locale: string): { date: string; time: string } {
  const d = new Date(ts)
  return {
    date: d.toLocaleDateString(locale, { month: 'short', day: 'numeric' }),
    // hour12:false — the user's example is `Oct 16 at 20:04`, not `08:04 PM`.
    time: d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false }),
  }
}

/** 首行时间戳的样式（Lane B 不碰这个类，样式留在这里）。 */
const SESSION_STARTED_STYLE: CSSProperties = {
  fontSize: 13,
  color: 'var(--ft-text-muted)',
  textAlign: 'center',
  margin: '8px 0 4px',
}

/**
 * #203：分隔条文案 —— 片段由纯函数 `gapDividerParts` 给，措辞全部走 i18n
 * （chat.gapDivider.today / .yesterday / .older），这里不写死任何英文。
 */
function gapDividerCopy(ts: number, now: number, locale: string): string {
  const parts = gapDividerParts(ts, now, locale)
  if (parts.kind === 'time') return t(locale, 'chat.gapDivider.today', { time: parts.time })
  if (parts.kind === 'yesterday') return t(locale, 'chat.gapDivider.yesterday', { time: parts.time })
  return t(locale, 'chat.gapDivider.older', { date: parts.date, time: parts.time })
}

export default function MessageList({
  onSend,
  session,
  onEditSave,
  running,
  fatiaoActive,
  bots,
  onOpenFatiaoTopup,
}: {
  onSend?: (text: string) => void
  /** When set, render this session instead of store.activeSessionId (history preview). */
  session?: Session | null
  onEditSave?: (
    sessionId: string,
    messageId: string,
    content: string,
    kbIds?: string[],
    kbSegments?: KBTextSegment[],
    knowledgeBases?: { id: string; name: string }[],
  ) => void
  running?: boolean
  /** True only when the active session actually runs on a FatiaoAI provider. */
  fatiaoActive?: boolean
  /** Bot registry for resolving A2A display names / avatars in trace rows. */
  bots?: readonly BotRecord[]
  /** Opens the in-place Steam top-up modal from the balance-error row. */
  onOpenFatiaoTopup?: () => void
}): JSX.Element {
  const { store, dispatch, hasOlderMessages, loadingOlderMessages, loadOlderMessages } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const resolveBotName = useCallback(
    (botId: string): string | undefined => {
      const clean = botId.startsWith('@') ? botId.slice(1) : botId
      const bot = bots?.find((b) => b.id === botId) ?? bots?.find((b) => b.id === clean)
      return bot?.name
    },
    [bots],
  )
  // #203：一次 render 只读一次钟 —— 同一屏里所有分隔条对「今天 / 昨天」的判断一致。
  const now = Date.now()
  const active =
    session ?? store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  const isPreview = session != null
  // F4 — is there an older page for the ACTIVE session, and is a page in flight?
  // Read through the context helpers (backed by SessionProvider's mirrored
  // pagination state) so the button appears without any scroll event firing: a
  // last page that folds into one rail + one short summary has no scrollbar at
  // all, and the scroll-top listener below can never run for it.
  const hasOlder = !isPreview && !!active?.id && (hasOlderMessages?.(active.id) ?? false)
  const loadingOlder = !!active?.id && (loadingOlderMessages?.(active.id) ?? false)
  const listRef = useRef<HTMLDivElement>(null)
  // Follow-the-bottom flag: updated on every scroll, read by the bottom-pin effect.
  const stickRef = useRef(true)
  const prevScrollTopRef = useRef(0)
  const programmaticRef = useRef(false)
  // #318 — generation tag for "clear the programmatic flag". A scheduled
  // clear from an older scroll must never disarm a newer one (and a flag set
  // right before a fast user scroll is consumed by the FIRST scroll event).
  const programmaticGenRef = useRef(0)
  const rAFScrollRef = useRef<number | null>(null)
  // #318 — clear the programmatic flag after the scroll event has been
  // dispatched (two frames), but only for the generation that armed it: a newer
  // programmatic scroll re-arms the flag, and a stale clear must not disarm it.
  const clearProgrammaticSoon = (gen: number): void => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        // Generation-matched: an earlier frame must never disarm a newer programmatic scroll.
        if (programmaticGenRef.current === gen) programmaticRef.current = false
      })
    })
  }
  const [detached, setDetached] = useState(false)

  // issue #233 §3 — reveal a search-hit message. The request lives in a module
  // store so it survives the async transcript rehydrate after `session/select`.
  // `jumpTick` re-runs this when a request arrives while the session is mounted.
  const [jumpTick, setJumpTick] = useState(0)
  useEffect(() => subscribeMessageJump(() => setJumpTick((v) => v + 1)), [])
  useEffect(() => {
    const sid = active?.id
    const target = pendingMessageJump(sid)
    if (!sid || !target) return
    let cancelled = false
    let highlightTimer: number | null = null
    let attempts = 0
    const find = (): HTMLElement | null =>
      listRef.current?.querySelector<HTMLElement>(messageDataSelector(target.messageId)) ?? null
    let highlightedEl: HTMLElement | null = null
    const reveal = (el: HTMLElement): void => {
      el.scrollIntoView({ block: 'center' })
      el.classList.add('ft-message-jump-hit')
      highlightedEl = el
      highlightTimer = window.setTimeout(
        () => el.classList.remove('ft-message-jump-hit'),
        MESSAGE_JUMP_HIGHLIGHT_MS,
      )
      clearMessageJump()
    }
    const step = (): void => {
      if (cancelled) return
      const el = find()
      if (el) {
        reveal(el)
        return
      }
      // Bounded: a target that no longer exists must not stay armed forever.
      if (attempts >= 40) {
        clearMessageJump()
        return
      }
      const loader = (window as unknown as { __fatiaoLoadOlder?: (sid: string) => Promise<boolean> })
        .__fatiaoLoadOlder
      if (!loader) {
        clearMessageJump()
        return
      }
      // Not mounted yet: the target is older than the first page — page back until
      // it appears (or history runs out).
      void loader(sid)
        .then((ok) => {
          if (cancelled) return
          attempts += 1
          if (!ok && !find()) {
            clearMessageJump()
            return
          }
          window.requestAnimationFrame(step)
        })
        .catch(() => {
          if (!cancelled) clearMessageJump()
        })
    }
    const raf = window.requestAnimationFrame(step)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(raf)
      if (highlightTimer !== null) window.clearTimeout(highlightTimer)
      highlightedEl?.classList.remove('ft-message-jump-hit')
    }
  }, [active?.id, jumpTick, active?.messages.length])

  // Ephemeral plugin message stream (capability-gated messageStream, main→renderer).
  // Per-mount local state — never persisted to pi-sessions. Card model:
  // { title?: string; body: string; level: 'info'|'warn'|'error' }. Dismissible.
  const [pluginCards, setPluginCards] = useState<
    Array<{ id: string; title?: string; body: string; level: 'info' | 'warn' | 'error'; at: number }>
  >([])
  useEffect(() => {
    const api = (window as unknown as Window).api
    if (typeof api?.onPluginMessagePush !== 'function') return
    const off = api.onPluginMessagePush((payload) => {
      const card = payload.card
      // card.level is unvalidated from main — whitelist before passing to antd Alert.
      const rawLevel = card.level ?? 'info'
      const level =
        rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'error' ? rawLevel : 'info'
      setPluginCards((prev) => [
        ...prev,
        {
          id:
            typeof crypto !== 'undefined' && 'randomUUID' in crypto
              ? crypto.randomUUID()
              : String(Date.now()) + Math.random(),
          title: card.title,
          body: card.body,
          level,
          at: payload.at,
        },
      ])
    })
    return () => off?.()
  }, [])

  // #157 — load-time ghost-card reconciliation. `artifact:changed` is a push; a renderer that
  // reloads (or a delete that landed while it was not mounted) never sees it, yet the session
  // store is PERSISTED — so the card came back forever and clicking it opened a panel reading
  // `Artifact not found`. The disk list is the truth: ONE `artifact:list` per session (never one
  // per card), then `artifact/remove` for every stored id the list does not have. A failed or
  // unreadable list removes nothing (fail-open — never prune a live artifact on a bad read).
  // `store` changes on every token; the live store is read through a ref so this effect runs
  // once per session, not once per render.
  const storeRef = useRef(store)
  storeRef.current = store
  const reconciledRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (isPreview) return
    const sid = active?.id
    if (!sid) return
    if (reconciledRef.current.has(sid)) return
    reconciledRef.current.add(sid)
    void (async () => {
      try {
        const res = (await window.api.artifactList({ sessionId: sid })) as unknown
        const listedIds = artifactListIds(res)
        if (!listedIds) return
        const stored = storeRef.current.sessions.find((s) => s.id === sid)?.artifacts ?? []
        for (const id of staleArtifactIds(stored, listedIds)) {
          dispatch({ type: 'artifact/remove', sessionId: sid, artifactId: id, silent: true })
        }
      } catch {
        // best-effort reconciliation — never break the transcript
      }
    })()
  }, [active?.id, isPreview, dispatch])

  const visible = active
    ? active.messages.filter(
        // #183: hidden trigger turns (automation / proactive) never render —
        // second line of defence against rows coming from an old renderer cache.
        (m) =>
          m.hidden !== true &&
          (m.role === 'user' || m.role === 'assistant' || m.role === 'system' || m.role === 'tool-call'),
      )
    : []
  // Keep state order append-only for replay, but place optimistic promotes next
  // to active assistant in display order. Native user_message later clears marker,
  // putting row back into normal transcript without changing persisted order.
  const pendingPromotes = visible.filter((m) => m.role === 'user' && m.steeringPending === true)
  const transcript = visible.filter((m) => !(m.role === 'user' && m.steeringPending === true))

  const isRunning = running ?? active?.running ?? false
  const lastUserMessageId = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) {
      if (transcript[i].role === 'user') return transcript[i].id
    }
    return null
  })()

  // Ephemeral pending: agent running and no assistant reply after last user message.
  const showPending = shouldShowPreFirstTokenPending(transcript, Boolean(active?.running))

  const lastMsg = transcript[transcript.length - 1]

  // Retry affordance for a transient failure: a network death ends the run as a
  // bare italic system row with no way out, so that row (and only the LAST one —
  // older failures would resend against a transcript that has moved on) gets a
  // small retry button. The target is the last user message of THIS session and
  // is withheld while a run is in flight, so a click can never enqueue a second
  // goal. The label is the existing 'output.workspace.retry' key (zh 重试 / en
  // Retry); no new copy is introduced here.
  const retryText = isRunning ? null : retryTargetText(transcript, { running: isRunning })
  const lastSystemErrorId = (() => {
    // Only the row the run died on: if the transcript has moved on past the
    // failure, an old error row must not offer to resend against a transcript
    // it no longer describes.
    const last = transcript[transcript.length - 1]
    if (!last || last.role !== 'system') return null
    return isRetryableErrorRow(last.content, locale, t) ? last.id : null
  })()
  const buildRetry = (m: { id: string; role: string }): { label: string; onRetry: () => void } | undefined => {
    if (!onSend || !retryText || isPreview) return undefined
    if (m.role !== 'system' || m.id !== lastSystemErrorId) return undefined
    return { label: t(locale, 'output.workspace.retry'), onRetry: () => onSend(retryText) }
  }
  // FatiaoAI out-of-credits: same row-ownership rule as retry (the LAST system
  // row only), but gated on the session's provider. A balance failure on
  // OpenAI/Anthropic/Gemini/custom keys must never grow a Steam top-up button.
  const lastBalanceErrorId = (() => {
    const last = transcript[transcript.length - 1]
    if (!last || last.role !== 'system') return null
    return isBalanceErrorRow(last.content, locale, t) ? last.id : null
  })()
  const buildTopup = (m: { id: string; role: string }): { label: string; onTopup: () => void } | undefined => {
    if (!fatiaoActive || !onOpenFatiaoTopup || isPreview || isRunning) return undefined
    if (m.role !== 'system' || m.id !== lastBalanceErrorId) return undefined
    return { label: t(locale, 'chat.fatiao.topupAction'), onTopup: onOpenFatiaoTopup }
  }
  const lastContentLen = lastMsg?.content?.length ?? 0
  // Thinking-only stream never bumps content length — pin must track thinking growth too.
  const lastThinkingLen = lastMsg?.thinking?.length ?? 0

  // Index of last assistant message (for follow-up chip placement)
  const lastAssistantIdx = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) {
      if (transcript[i].role === 'assistant') return i
    }
    return -1
  })()
  // Display assembly with promote relocation. Upgraded promote rows were moved
  // to the state tail by moveToEnd at consumption time; pending rows are
  // relocated relative to them so the visible order is:
  //   [inner-loop output] [upgraded promote rows, FIFO] [pending rows, FIFO]
  //   [output produced AFTER the promotes were consumed]
  // The insertion anchor is the LAST upgraded steering row (or the last
  // assistant when none): each promote's answer streams directly below it, so
  // the next promote must slot above that answer, preserving click order.
  const lastUpgradedSteeringIdx = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) {
      const m = transcript[i]
      if (m.role === 'user' && m.steering === true) return i
    }
    return -1
  })()
  const anchorIdx = Math.max(lastAssistantIdx, lastUpgradedSteeringIdx)
  // When no persisted assistant exists, pending rows render AFTER the spinner
  // (see the lastAssistantIdx < 0 block below). Putting them in displayMessages
  // here as well double-paints the same ↑ bubble above and below the output.
  const displayMessages =
    lastAssistantIdx < 0
      ? transcript
      : [
          ...transcript.slice(0, anchorIdx + 1),
          ...pendingPromotes,
          ...transcript.slice(anchorIdx + 1),
        ]
  // Tool-call rows are appended after the assistant stream starts, so they sit
  // BELOW the finished answer in array order. Group them onto the owning
  // assistant (same turnId, else same runId) so they render between thinking
  // and the answer — after the run ends they stay visible with the bubble.
  // #293: build turn process rail layout (pure function, view-level grouping)
  const { railByAssistantId, suppressOwnThinkingIds, trailingActiveRail, consumedMessageIds, hoistedArtifactIdsByAssistantId, trailingArtifactIds: rawTrailingArtifactIds } = buildTurnProcessLayout(displayMessages, isRunning)
  // Artifacts already owned by a user attachment bubble must never render a
  // second card on the assistant side (channel/desktop uploads).
  const userAttachmentArtifactIds = new Set<string>()
  for (const source of [active?.messages ?? [], displayMessages]) {
    for (const m of source) {
      if (m.role !== 'user' || !m.attachments?.length) continue
      for (const att of m.attachments) {
        if (typeof att?.artifactId === 'string' && att.artifactId) {
          userAttachmentArtifactIds.add(att.artifactId)
        }
      }
    }
  }
  const trailingArtifactIds = rawTrailingArtifactIds.filter(
    (aid) =>
      !userAttachmentArtifactIds.has(aid) &&
      !isUserUploadArtifact(active?.artifacts.find((x) => x.id === aid)),
  )

  const toolsByAssistantId = new Map<string, typeof transcript>()
  const nestedToolIds = new Set<string>()
  const assistants = displayMessages.filter((m) => m.role === 'assistant')
  // #293: handle consumedMessageIds cleanly - omit consumed rail steps from both paintMessages and toolsByAssistantId
  for (const m of displayMessages) {
    if (consumedMessageIds.has(m.id)) {
      nestedToolIds.add(m.id)
      continue
    }
    if (m.role !== 'tool-call') continue
    const owner = m.turnId
      ? assistants.findLast((a) => a.turnId === m.turnId)
      : assistants.findLast((a) => a.runId && a.runId === m.runId)
    if (!owner) continue
    const list = toolsByAssistantId.get(owner.id) ?? []
    list.push(m)
    toolsByAssistantId.set(owner.id, list)
    nestedToolIds.add(m.id)
  }
  const paintMessages = displayMessages.filter((m) => !nestedToolIds.has(m.id))
  const lastAssistantDisplayIdx = paintMessages.findLastIndex((m) => m.role === 'assistant')

  // In-chat A2A collaboration traces: load persisted traces for the active
  // session and refresh on run start/end plus when an a2a.send tool row appears
  // or settles. Missing IPC (tests/preload mocks) is a graceful no-op.
  const [a2aTraces, setA2aTraces] = useState<A2aTrace[]>([])
  const a2aToolSig = transcript
    .filter((m) => m.role === 'tool-call' && isA2aToolName(m.toolName))
    .map((m) => `${m.id}:${m.toolRunning === true ? 'r' : m.toolOk === false ? 'f' : 'd'}`)
    .join(',')
  const activeSessionId = active?.id ?? null
  useEffect(() => {
    if (isPreview || !activeSessionId) {
      setA2aTraces([])
      return
    }
    const load = (window as unknown as {
      api?: { a2a?: { traces?: (opts?: { limit?: number; parentSessionId?: string }) => Promise<unknown> } }
    }).api?.a2a?.traces
    if (typeof load !== 'function') {
      setA2aTraces([])
      return
    }
    let cancelled = false
    void Promise.resolve(load({ parentSessionId: activeSessionId, limit: 200 }))
      .then((raw) => {
        if (cancelled) return
        let payload: unknown = raw
        if (raw && typeof raw === 'object' && 'ok' in raw) {
          const env = raw as { ok?: boolean; value?: unknown }
          payload = env.ok === true ? env.value : []
        }
        const list = Array.isArray(payload) ? (payload as A2aTrace[]) : []
        setA2aTraces(
          list.filter(
            (t) => !t || typeof t !== 'object' || !t.parentSessionId || t.parentSessionId === activeSessionId,
          ),
        )
      })
      .catch(() => {
        if (!cancelled) setA2aTraces([])
      })
    return () => {
      cancelled = true
    }
  }, [isPreview, activeSessionId, isRunning, a2aToolSig])

  const a2aMatch = matchA2aTurnTraces(transcript, a2aTraces, {
    callerBotId: active?.botId ?? store.activeBotId,
    now,
  })
  // #203：每行的「上一条真实消息」—— 工具行被跳过。一次工具能跑几十分钟，
  // 用它当分隔条锚点会在同一轮对话中间插时间条（win-arm64 真机复现）。
  const prevRealMessage: ((typeof paintMessages)[number] | null)[] = []
  {
    let last: (typeof paintMessages)[number] | null = null
    for (const m of paintMessages) {
      prevRealMessage.push(last)
      if (m.role !== 'tool-call') last = m
    }
  }

  // F4 pagination: scroll-top OR the visible「加载更早消息」button → load the
  // older page. Shared by both entry points, and the viewport is re-anchored ONE
  // FRAME AFTER React commits the prepended rows.
  const loadingOlderRef = useRef(false)
  const atTopHintRef = useRef(false)
  const [atTopReached, setAtTopReached] = useState(false)
  const triggerLoadOlder = useCallback(async (): Promise<void> => {
    // Preview (history) never paginates; the ref guard keeps a second click /
    // scroll event from firing a duplicate fetch before React commits.
    if (isPreview || !active?.id || loadingOlderRef.current) return
    const sid = active.id
    const loader =
      loadOlderMessages ??
      (window as unknown as { __fatiaoLoadOlder?: (sid: string) => Promise<boolean> }).__fatiaoLoadOlder
    if (typeof loader !== 'function') return
    loadingOlderRef.current = true
    const el = listRef.current
    const prevH = el?.scrollHeight ?? 0
    const prevTop = el?.scrollTop ?? 0
    const ok = await loader(sid).catch(() => false)
    loadingOlderRef.current = false
    if (ok && el) {
      // #318/F4 — measuring scrollHeight synchronously here still reads the
      // PRE-prepend DOM, so the old `nextH - prevH + scrollTop` move landed at the
      // wrong offset. A rAF runs after the commit, when the prepended page is
      // actually in the DOM and the viewport can stay on the same message.
      window.requestAnimationFrame(() => {
        const nextH = el.scrollHeight
        if (nextH > prevH) el.scrollTop = prevTop + (nextH - prevH)
      })
      return
    }
    // No older page left (or the load failed): the light「已到顶部」hint, once
    // per approach — same affordance the scroll-top path always had.
    if (!atTopHintRef.current) {
      atTopHintRef.current = true
      setAtTopReached(true)
      window.setTimeout(() => setAtTopReached(false), 2500)
    }
  }, [active?.id, isPreview, loadOlderMessages])
  useEffect(() => {
    const el = listRef.current
    if (!el) return

    const onWheel = (e: WheelEvent): void => {
      if (shouldDetachOnWheel(e.deltaY)) {
        stickRef.current = false
        setDetached(true)
        if (rAFScrollRef.current) {
          cancelAnimationFrame(rAFScrollRef.current)
          rAFScrollRef.current = null
        }
      }
    }

    let touchStartY = 0
    const onTouchStart = (e: TouchEvent): void => {
      if (!e.touches.length) return
      touchStartY = e.touches[0].clientY
    }
    const onTouchMove = (e: TouchEvent): void => {
      if (!e.touches.length) return
      const currentY = e.touches[0].clientY
      if (shouldDetachOnTouchMove(touchStartY, currentY)) {
        stickRef.current = false
        setDetached(true)
        if (rAFScrollRef.current) {
          cancelAnimationFrame(rAFScrollRef.current)
          rAFScrollRef.current = null
        }
      }
    }

    const onPointerDown = (e: PointerEvent): void => {
      // Clicking scrollbar track → detach immediately
      if (e.offsetX > el.clientWidth || e.offsetX < 0) {
        stickRef.current = false
        setDetached(true)
        if (rAFScrollRef.current) {
          cancelAnimationFrame(rAFScrollRef.current)
          rAFScrollRef.current = null
        }
      }
    }

    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: true })
    el.addEventListener('pointerdown', onPointerDown, { passive: true })

    const onScroll = async (): Promise<void> => {
      const { scrollTop, scrollHeight, clientHeight } = el
      // #318 — a programmatic scroll produces exactly ONE scroll event. Consume
      // the flag here so a user scroll immediately after it is classified as
      // user-driven instead of being swallowed by a still-set flag.
      const programmatic = programmaticRef.current
      if (programmatic) programmaticRef.current = false
      const result = nextStickStateOnScroll({
        currentStick: stickRef.current,
        prevScrollTop: prevScrollTopRef.current,
        metrics: el,
        programmatic
      })
      stickRef.current = result.stick
      setDetached(result.detached)
      prevScrollTopRef.current = scrollTop

      // Stick tracking runs in BOTH preview and live mode; only the load-older
      // branch below stays preview-gated (unchanged behaviour).
      if (isPreview) return
      if (el.scrollTop > 40) return
      if (loadingOlderRef.current) return
      if (!active?.id) return
      // Same entry point as the button: keeps the re-entrancy guard and the
      // post-commit scroll anchoring in one place.
      await triggerLoadOlder()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('pointerdown', onPointerDown)
      if (rAFScrollRef.current) {
        cancelAnimationFrame(rAFScrollRef.current)
        rAFScrollRef.current = null
      }
    }
  }, [active?.id, isPreview, active?.messages.length, triggerLoadOlder])
  // reset hint + scroll-detached state on session switch (local scroll state is per-session)
  useEffect(() => {
    atTopHintRef.current = false
    setAtTopReached(false)
    stickRef.current = true
    setDetached(false)
    prevScrollTopRef.current = 0
  }, [active?.id])

  // ResizeObserver to preserve pin-to-bottom when content size changes.
  // #318 — observing the scroll CONTAINER alone misses the common streaming case:
  // the container height is fixed by flex, while the inner rows grow. Observe
  // every child (re-observed on mutation) as well, so a token that makes a row
  // taller still reattaches to the bottom.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    let cancelled = false
    const scheduleReattach = (): void => {
      if (cancelled || !listRef.current) return
      if (stickRef.current) {
        const innerEl = listRef.current
        if (!innerEl) return
        window.requestAnimationFrame(() => {
          if (cancelled || !stickRef.current || !innerEl) return
          const gen = ++programmaticGenRef.current
          programmaticRef.current = true
          innerEl.scrollTop = innerEl.scrollHeight
          prevScrollTopRef.current = innerEl.scrollTop
          clearProgrammaticSoon(gen)
        })
      }
    }
    const resizeObserver = new ResizeObserver(() => scheduleReattach())
    const observed = new Set<Element>()
    const observeChildren = (): void => {
      for (const child of Array.from(el.children)) {
        if (observed.has(child)) continue
        observed.add(child)
        resizeObserver.observe(child)
      }
    }
    resizeObserver.observe(el)
    observeChildren()
    const mutationObserver = new MutationObserver(() => {
      observeChildren()
      scheduleReattach()
    })
    mutationObserver.observe(el, { childList: true })
    return () => {
      cancelled = true
      mutationObserver.disconnect()
      resizeObserver.disconnect()
    }
  }, [active?.messages ? active.messages.length > 0 : false])

  // Newest visible row is the user's own → their send forces the view back to the bottom.
  const newestVisible = visible[visible.length - 1]
  const newestVisibleIsUser = newestVisible?.role === 'user'

  // Pin bottom after send / status / stream. rAF once per dep change — avoid double-rAF+80ms thrash on every token.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    let cancelled = false

    const pin = (): void => {
      if (cancelled || !listRef.current) return
      // Follow only when the user is at the bottom, or they just sent a message.
      // Assistant/tool growth and older-page prepends must not yank the view back.
      if (!stickRef.current && !newestVisibleIsUser) return

      // Set stick state BEFORE scheduling rAF scroll for newestVisibleIsUser case
      if (newestVisibleIsUser) {
        stickRef.current = true
        setDetached(false)
      }

      // Coalesce via requestAnimationFrame
      if (rAFScrollRef.current) cancelAnimationFrame(rAFScrollRef.current)
      rAFScrollRef.current = window.requestAnimationFrame(() => {
        if (!stickRef.current || !listRef.current) return
        const gen = ++programmaticGenRef.current
        programmaticRef.current = true
        try {
          el.scrollTop = el.scrollHeight
          prevScrollTopRef.current = el.scrollTop
        } finally {
          // Generation-matched: an older clear cannot disarm a newer scroll.
          clearProgrammaticSoon(gen)
        }
        rAFScrollRef.current = null
      })
    }
    pin()
    const id = window.requestAnimationFrame(pin)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(id)
    }
  }, [active?.messages.length, active?.running, showPending, lastContentLen, lastThinkingLen])

  // No active session → hero.  No messages + not running → hero.
  // Preview (history): empty transcript shows plain empty, not new-task chips.
  // The wrap div stays mounted across the empty<->non-empty switch so the
  // Resize/Mutation observers (keyed on `hasMessages`) never detach from a
  // replaced DOM node when the first message lands.
  if (!active || (active.messages.length === 0 && !active.running)) {
    if (isPreview) {
      return (
        <div className="ft-chat-messages-wrap">
        <div className="ft-chat-messages" ref={listRef}>
          <div className="ft-hero">
            <p className="ft-hero-sub">{t(locale, 'automation.historyEmpty')}</p>
          </div>
        </div>
        </div>
      )
    }
    return (
      <div className="ft-chat-messages-wrap">
      <div className="ft-chat-messages" ref={listRef}>
        <div className="ft-hero">
          {/* #267 #18 — the hero tagline (title + "describe your goal" subtitle) is
              gone on every bot: the empty session shows the heatmap and the composer,
              nothing that reads like a first-run pitch. hero.noSelection.* stays in
              the packs for parity but has no reader in this mount. */}
          {/* hero.chips.* keys are retained in the locale packs for parity; the
              chip row itself was removed (it crowded the hero above the heatmap). */}
          {/* 会话右侧「+」新建出来的空会话也走这条分支（activeSessionId 非空、消息为 0），
              所以热力图必须挂在这里，不能只挂在 NewTaskPage —— 否则加号页没有热力图。 */}
          <HeroHeatmap locale={locale} />
        </div>
      </div>
      </div>
    )
  }

  const dismissPluginCard = (id: string): void =>
    setPluginCards((prev) => prev.filter((c) => c.id !== id))

  return (
    <div className="ft-chat-messages-wrap">
      <div className="ft-chat-messages" ref={listRef}>
      {/* 会话首行时间（user item #11）：侧栏行只剩标题，时间到这里来，居中、只用一次。 */}
      <div className="ft-session-started-at" style={SESSION_STARTED_STYLE}>
        {t(
          locale,
          'chat.sessionStartedAt',
          sessionStartedAtParts(sessionStartedAtTs(active), locale),
        )}
      </div>
      {/* F4 — 「加载更早消息」. Read more history WITHOUT a scrollbar: the last page
          of a long session can fold into one rail + one short summary, so this
          button is the only reachable trigger. Clicking it never depends on
          scrollHeight > clientHeight. */}
      {hasOlder && (
        <div className="ft-load-older-wrap">
          <button
            type="button"
            className="ft-load-older-btn"
            disabled={loadingOlder}
            onClick={() => void triggerLoadOlder()}
          >
            {loadingOlder ? t(locale, 'chat.loadingOlder') : t(locale, 'chat.loadOlder')}
          </button>
        </div>
      )}
      {atTopReached && <div className="ft-load-hint" role="status" aria-live="polite">{t(locale, 'chat.topReached')}</div>}
      {pluginCards.map((c) => (
        <Alert
          key={c.id}
          className="ft-plugin-message"
          type={c.level === 'warn' ? 'warning' : c.level}
          showIcon
          closable
          onClose={() => dismissPluginCard(c.id)}
          message={c.title ?? c.body}
          description={c.title ? c.body : undefined}
        />
      ))}
      {paintMessages.map((m, i) => {
          // Artifact cards for this row (assistant artifactIds; deduped by role).
          // Hoisted ids come from consumed intermediate empty assistant rows in
          // the same rail segment, so import/create/update cards never disappear.
          const hoistedIds = m.role === 'assistant' ? hoistedArtifactIdsByAssistantId.get(m.id) : undefined
          const cardIds = hoistedIds && hoistedIds.length > 0 ? uniqueArtifactIds([...hoistedIds, ...messageCardIds(m)]) : messageCardIds(m)
          const renderCardIds = m.role === 'assistant' ? cardIds.filter((aid) => !userAttachmentArtifactIds.has(aid)) : cardIds
          return (
          // #203：分隔条与消息是兄弟节点，外面这层 Fragment 只为了把 key 挂到
          // 数组项上（map 返回的元素必须有 key），里面的 Fragment 保持原样。
          <React.Fragment key={`${m.id}-gap`}>
          {/* #203：隔了很久（>= GAP_DIVIDER_MS）才插一条居中时间条；第一条永远不插。
              prev 取 paintMessages 的上一行 —— 那是用户真正看到的上一行
              （tool-call 行已经折进所属 assistant）。 */}
          {i > 0 && shouldShowGapBetween(prevRealMessage[i], m) && (
            <div
              className="ft-gap-divider"
              role="separator"
              style={SESSION_STARTED_STYLE}
              title={gapDividerAbsolute(m.createdAt, locale)}
            >
              {gapDividerCopy(m.createdAt, now, locale)}
            </div>
          )}
          <React.Fragment key={m.id}>
            {m.role === 'tool-call' ? (
              <ToolCallRow message={m} resolveBotName={resolveBotName} />
            ) : (
              <MessageBubble
                message={m}
                canEdit={!isPreview && m.id === lastUserMessageId && !isRunning}
                a2aTraces={m.role === 'assistant' ? a2aMatch.byAssistantId.get(m.id) : undefined}
                bots={bots}
                isLastAssistant={i === lastAssistantDisplayIdx}
                sessionId={active?.id}
                nestedTools={m.role === 'assistant' ? toolsByAssistantId.get(m.id) : undefined}
                suppressOwnThinking={suppressOwnThinkingIds.has(m.id)}
                retry={buildRetry(m)}
                topupAction={buildTopup(m)}
                processRail={railByAssistantId.has(m.id) ? <TurnProcessRail key={railByAssistantId.get(m.id)!.turnKey} group={railByAssistantId.get(m.id)!} /> : undefined}
                onEditSave={
                  onEditSave && active
                    ? (messageId, content, kbIds, kbSegments, knowledgeBases) =>
                        onEditSave(active.id, messageId, content, kbIds, kbSegments, knowledgeBases)
                    : undefined
                }
              />
            )}
          {m.role === 'assistant' && renderCardIds.length > 0 && (
            <div className="ft-artifact-card-group">
              {renderCardIds.map((aid) => {
                const a = active?.artifacts.find((x) => x.id === aid)
                if (!a) return null
                return (
                  <ArtifactChatCard
                    key={a.id}
                    artifact={a}
                    onOpen={() =>
                      dispatch({ type: 'ui/selectArtifact', sessionId: active!.id, artifactId: a.id })
                    }
                  />
                )
              })}
            </div>
          )}
          {/* Follow-up chips: only on last finished assistant with followUps */}
      {i === lastAssistantDisplayIdx &&
        !active?.running &&
        m.durationMs != null &&
        m.followUps &&
        m.followUps.length > 0 && (
          <div className="ft-followups">
            <div className="ft-followups-label">{t(locale, 'chat.followUps.label')}</div>
            <div className="ft-followups-chips">
              {m.followUps.map((text, fi) => (
                <button key={fi} className="ft-chip" onClick={() => onSend?.(text)}>
                  {text}
                </button>
              ))}
            </div>
          </div>
        )}
      </React.Fragment>
      </React.Fragment>
      )})}
      {a2aMatch.orphan.length > 0 && (
        <div className="ft-bubble-wrap ft-bubble-wrap-assistant">
          <div className="ft-assistant-row">
            <div className="ft-assistant-col">
              <A2aTraceRow
                traces={a2aMatch.orphan}
                locale={locale}
                bots={bots}
                botName={resolveBotName}
              />
            </div>
          </div>
        </div>
      )}
      {trailingActiveRail && (
        <div className="ft-bubble-wrap ft-bubble-wrap-assistant">
          <div className="ft-assistant-row">
            <div className="ft-assistant-col">
              <TurnProcessRail key={trailingActiveRail.turnKey} group={trailingActiveRail} />
            </div>
          </div>
        </div>
      )}
      {trailingArtifactIds.length > 0 && (
        <div className="ft-artifact-card-group">
          {trailingArtifactIds.map((aid) => {
            const a = active?.artifacts.find((x) => x.id === aid)
            if (!a) return null
            return (
              <ArtifactChatCard
                key={a.id}
                artifact={a}
                onOpen={() =>
                  dispatch({ type: 'ui/selectArtifact', sessionId: active!.id, artifactId: a.id })
                }
              />
            )
          })}
        </div>
      )}
      {showPending && (
        <div
          className="ft-bubble-wrap ft-bubble-wrap-assistant"
          aria-live="polite"
          aria-label={t(locale, 'chat.pending')}
        >
          <div className="ft-assistant-row">
            <div className="ft-assistant-col">
              {/* #281 — assistant logo/name hidden per user confirmation */}
              <div className="ft-bubble-pending">
                <span className="ft-run-spinner" aria-hidden />
                {/* #293: pre-first-token phase hint */}
                {(() => {
                  const phase = derivePreFirstTokenHint(showPending, isRunning)
                  return phase === 'pre-first-token' ? (
                    <span className="ft-phase-hint-text">{t(locale, 'chat.phase.preparing')}</span>
                  ) : null
                })()}
              </div>
            </div>
          </div>
        </div>
      )}
      {lastAssistantIdx < 0 && pendingPromotes.map((m) => (
        <MessageBubble
          key={m.id}
          message={m}
          canEdit={false}
          isLastAssistant={false}
          sessionId={active?.id}
        />
      ))}

      </div>

      {/* Jump-to-bottom pill when detached from bottom (not in preview mode) */}
      {!isPreview && detached && (
        <button
          className="ft-chat-jump-bottom"
          type="button"
          onClick={() => {
            stickRef.current = true
            setDetached(false)
            const gen = ++programmaticGenRef.current
            programmaticRef.current = true
            try {
              if (listRef.current) {
                listRef.current.scrollTop = listRef.current.scrollHeight
                prevScrollTopRef.current = listRef.current.scrollTop
              }
            } finally {
              clearProgrammaticSoon(gen)
            }
          }}
          aria-label={t(locale, 'chat.jumpToBottom')}
          title={t(locale, 'chat.jumpToBottom')}
        >
          {t(locale, 'chat.jumpToBottom')}
        </button>
      )}
    </div>
  )
}
