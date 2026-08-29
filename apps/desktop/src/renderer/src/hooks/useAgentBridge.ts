import { useCallback, useEffect, useRef, useState } from 'react'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale, MessageKey } from '../i18n/i18n'
import type { AgentEvent, SubagentAgentView } from '../../../main/agent/types'
import { getKbIds, type SessionAction, QueuedMessage, Artifact, Attachment, SessionPermissionMode, KBTextSegment } from '../types/session'
import type { ApprovalPrompt, ApprovalResolveOpts } from '../chat/ApprovalModal'
/** Snapshot of a session's todo list. */
export type TodoSnapshot = {
  tasks: Array<{
    id: number
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    blockedBy?: number[]
  }>
  nextId: number
  ts?: number
}

/** Snapshot of active subagents for a session. */
export type SubagentSnapshot = {
  agents: SubagentAgentView[]
  ts?: number
}

/** Inline ask-user prompt shape shared with the host ask-card renderer. */
type AskUserPrompt = {
  requestId: string
  sessionId: string
  runId: string
  askKind: 'select' | 'input' | 'confirm'
  title: string
  options?: string[]
  placeholder?: string
  message?: string
}

const ERR_KEYS = new Set([
  'E_NO_CREDENTIALS',
  'E_MODEL_NOT_FOUND',
  'E_NO_RESPONSE',
  'E_MODEL_AUTH',
  'E_MODEL_RATE',
  'E_MODEL_NETWORK',
  'E_MODEL_ERROR',
  'E_SESSION_RUNNING',
  'E_SANDBOX_DENIED_RO',
  'E_SANDBOX_DENIED',
])

function friendlyAgentError(locale: AppLocale, event: { message?: string; fatiaoCode?: string }): string {
  const code = event.fatiaoCode?.trim()
  if (code && ERR_KEYS.has(code)) {
    return t(locale, `chat.err.${code}` as MessageKey)
  }
  // Prefer already-friendly main message; never show empty
  const msg = event.message?.trim()
  if (msg) return msg
  return t(locale, 'chat.failed')
}

const uuid = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random()}`
}

type StreamMap = Map<string, { messageId: string; text: string; thinking: string; firstTextTs: number; runId?: string }>

function applyAgentEvent(
  event: AgentEvent,
  dispatch: (a: SessionAction) => void,
  streamMsg: StreamMap,
  locale: AppLocale,
  opts?: { skipIfReplay?: boolean; silent?: boolean },
): void {
  const sid = event.sessionId
  if (!sid) return

  const silent = !!opts?.silent
  if (event.kind === 'assistant_thinking' && event.text) {
    const key = `${sid}:${event.runId}`
    const prev = streamMsg.get(key)
    const nowTs = event.ts || Date.now()
    if (!prev) {
      const messageId = uuid()
      streamMsg.set(key, { messageId, text: '', thinking: event.text, firstTextTs: nowTs, runId: event.runId })
      dispatch({
        type: 'message/append',
        sessionId: sid,
        silent,
        message: {
          id: messageId,
          role: 'assistant',
          content: '',
          thinking: event.text,
          createdAt: nowTs,
          runId: event.runId
        }
      })
    } else {
      const nextThinking = prev.thinking + event.text
      streamMsg.set(key, { ...prev, thinking: nextThinking })
      // Append thinking text; do NOT touch thinkingCollapsed — user collapse must win.
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: prev.messageId,
        silent,
        thinking: nextThinking
      })
    }
    return
  }

  if (event.kind === 'assistant_text' && event.text) {
    const key = `${sid}:${event.runId}`
    const prev = streamMsg.get(key)
    const nowTs = event.ts || Date.now()
    if (!prev) {
      const messageId = uuid()
      streamMsg.set(key, { messageId, text: event.text, thinking: '', firstTextTs: nowTs, runId: event.runId })
      dispatch({
        type: 'message/append',
        sessionId: sid,
        silent,
        message: {
          id: messageId,
          role: 'assistant',
          content: event.text,
          createdAt: nowTs,
          runId: event.runId
        }
      })
    } else {
      const next = prev.text + event.text
      streamMsg.set(key, { ...prev, text: next })
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: prev.messageId,
        silent,
        content: next
      })
    }
    // Status stays thinking while streaming text; do not mirror body into composer chrome.
    return
  }

  // tool_start: no chat bubble (internal). Artifacts still from tool_end.
  if (event.kind === 'tool_start' && event.call) {
    return
  }

  if (event.kind === 'tool_end' && event.call) {
    // tool_end.result may be object (details) or JSON string (content text).
    const toolName = event.call.name.replace(/_/g, '.')
    // Detect artifact tools BEFORE legacy path — emit new-format index entry, no chat bubble.
    if (event.ok && (toolName === 'artifact.create' || toolName === 'artifact.update')) {
      let result: { id?: string; format?: string; title?: string; status?: string } | null = null
      if (event.result && typeof event.result === 'object') {
        result = event.result as unknown as typeof result
      } else if (typeof event.result === 'string') {
        try { const parsed = JSON.parse(event.result); if (parsed && typeof parsed === 'object') result = parsed } catch { /* not json */ }
      }
      if (result && typeof result.id === 'string' && result.id.length > 0 && result.format) {
        const fmt = result.format as import('../types/session').ArtifactFormat
        const runId = event.runId
        const streamEntry = streamMsg.get(`${sid}:${runId}`)
        const messageId = streamEntry?.messageId
        const now = event.ts || Date.now()
        dispatch({
          type: 'artifact/append',
          runId,
          messageId,
          silent,
          artifact: {
            id: result.id,
            sessionId: sid,
            createdAt: now,
            kind: 'tool-result',
            title: result.title ?? '',
            ok: true,
            summary: '',
            format: fmt,
            status: (result.status as Artifact['status']) ?? 'draft',
            editable: fmt !== 'file',
            downloadable: true,
            runId,
            messageId,
          },
        })
        if (toolName === 'artifact.update' && result.status) {
          dispatch({
            type: 'artifact/update',
            sessionId: sid,
            artifactId: result.id,
            silent,
            status: result.status as Artifact['status'],
            ...(result.title ? { title: result.title } : {}),
          })
        }
        return
      }
    }


    // No tool-result chat bubble — right panel only.
    // Prefer message on failure so artifact summary is human-readable.
    const valStr = (
      event.ok === false && event.message
        ? event.message
        : event.result != null
          ? typeof event.result === 'string'
            ? event.result
            : JSON.stringify(event.result)
          : (event.message ?? '')
    )
    const summary = valStr.length > 80 ? valStr.slice(0, 80) + '…' : valStr
    const looksLikePath =
      typeof event.result === 'string' &&
      (/\.(bmp|png|jpg|txt)$/i.test(event.result) ||
        event.result.includes('素材库') ||
        event.call.name.includes('Generate'))
    dispatch({
      type: 'artifact/append',
      silent,
      artifact: {
        id: uuid(),
        sessionId: sid,
        createdAt: event.ts || Date.now(),
        kind: looksLikePath ? 'path' : 'tool-result',
        title: event.call.name,
        ok: event.ok ?? false,
        summary,
        detail: event.result,
        ...(looksLikePath && typeof event.result === 'string' ? { path: event.result } : {})
      }
    })
    return
  }

  if (event.kind === 'done') {
    const key = `${sid}:${event.runId}`
    const entry = streamMsg.get(key)
    if (entry) {
      const nowTs = event.ts || Date.now()
      const patch: Record<string, unknown> = {
        content: entry.text,
        durationMs: Math.max(0, nowTs - entry.firstTextTs),
      }
      if (entry.thinking.length > 0) {
        patch.thinkingCollapsed = true
        patch.thinking = entry.thinking
      }
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: entry.messageId,
        silent,
        ...patch
      } as SessionAction)
    } else if (!opts?.skipIfReplay) {
      const messageId = uuid()
      // Synthetic empty bubble only guards the re-typewriter path (durationMs 0).
      // Both dispatches stay silent so it never bumps updatedAt / pollutes
      // persistence or the knowledge index.
      dispatch({ type: 'message/append', sessionId: sid, silent: true, message: { id: messageId, role: 'assistant', content: '', createdAt: event.ts || Date.now(), runId: event.runId } })
      dispatch({ type: 'message/update', sessionId: sid, messageId, silent: true, durationMs: 0 } as SessionAction)
    }
    streamMsg.delete(key)
    // no status bubble — agent text/tools already in chat
    // running flag: do NOT clear here — queue drain may still own session.
    // onAgentLog / onSend finally re-sync via agentSubscribe.busy.
    return
  }

  if (event.kind === 'error' || event.kind === 'cancelled') {
    const key = `${sid}:${event.runId}`
    const entry = streamMsg.get(key)
    if (entry) {
      const nowTs = event.ts || Date.now()
      // Always stamp durationMs so UI never re-typewriters this bubble on session switch.
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: entry.messageId,
        silent,
        content: entry.text,
        durationMs: Math.max(0, nowTs - entry.firstTextTs),
        ...(entry.thinking.length > 0
          ? { thinkingCollapsed: true, thinking: entry.thinking }
          : {})
      })
    }
    streamMsg.delete(key)
    if (!opts?.skipIfReplay) {
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: 'system',
          content:
            event.kind === 'cancelled'
              ? t(locale, 'chat.cancelled')
              : friendlyAgentError(locale, event),
          createdAt: event.ts || Date.now()
        }
      })
    }
    // running flag: re-sync after terminal (queue may still be busy)
  }
}

/** Main busy = active run OR pending queue (agent:subscribe.busy / status+queueLength). */
async function syncSessionBusy(
  sid: string,
  dispatch: (a: SessionAction) => void,
  localBusy = false,
): Promise<void> {
  try {
    const res = (await window.api.agentSubscribe({ sessionId: sid })) as {
      ok?: boolean
      value?: { status?: string; queueLength?: number; busy?: boolean }
    }
    if (!res?.ok || !res.value) return
    const { status, queueLength = 0, busy } = res.value
    const isBusy =
      localBusy ||
      (typeof busy === 'boolean'
        ? busy
        : status === 'running' || queueLength > 0)
    dispatch({ type: 'agent/setRunning', running: isBusy, sessionId: sid })
  } catch {
    // ignore
  }
}

export function useAgentBridge() {
  const { store, dispatch } = useSession()
  const { settings, setLastChatModel } = useSettings()
  const storeRef = useRef(store)
  storeRef.current = store
  const localeRef = useRef(settings.locale)
  localeRef.current = settings.locale
  const setLastChatModelRef = useRef(setLastChatModel)
  setLastChatModelRef.current = setLastChatModel

  const unsubRef = useRef<(() => void) | null>(null)
  const streamMsgRef = useRef<StreamMap>(new Map())
  /** Skip ring replay once this sid:runId was already painted or reattached. */
  const replayedRunRef = useRef(new Set<string>())
  /** Terminal runIds (`sid:runId`) — drop late assistant_* after done/error/cancelled. */
  const sealedRunRef = useRef(new Set<string>())
  /** Live runId per session — ignore stale terminal events from superseded runs. */
  const liveRunRef = useRef(new Map<string, string>())
  /** Re-entrancy lock — prevent double-submit (Bug 2). */
  const sendLockRef = useRef(false)
  /** Sessions terminalized via live onAgentLog → onSend skips duplicate {ok:false} bubble. */
  const terminalLiveRef = useRef(new Set<string>())
  /** Sessions terminalized via onSend {ok:false} → onAgentLog skips duplicate. */
  const terminalSyncRef = useRef(new Set<string>())
  /** Cancel intent timestamps — block reattach setRunning(true) for 2s (onSend clears intent). */
  const cancelIntentRef = useRef(new Map<string, number>())
  /** Per-session run generation — stale finally/safety-net must not kill a newer run. */
  const runGenRef = useRef(new Map<string, number>())
  /** Stop safety-net timer ids per session. */
  const stopTimerRef = useRef(new Map<string, number>())
  /** Sessions past setRunning(true) still in onSend path. Blocks reattach idle wipe. Not global sendLock. */
  const kickoffRef = useRef(new Set<string>())
  /** Per-session deferred message queue (renderer-side, cap 8). */
  const queueRef = useRef(new Map<string, QueuedMessage[]>())
  /** Per-session drain lock — sync claim before await runOne. */
  const drainLockRef = useRef(new Set<string>())
  /** Per-message promote lock — prevents double-promote of the same queued item (keyed by messageId). */
  const promotingRef = useRef(new Set<string>())
  /** Renderer-local busy: in-flight kickoff, drain lock, or pending queue. */
  const localBusy = (s: string): boolean =>
    kickoffRef.current.has(s) ||
    drainLockRef.current.has(s) ||
    (queueRef.current.get(s)?.length ?? 0) > 0
  const [queueTick, setQueueTick] = useState(0)
  const bumpQueue = () => setQueueTick((t) => t + 1)
  const askUserBySessionRef = useRef(new Map<string, AskUserPrompt>())
  const [askUserTick, setAskUserTick] = useState(0)
  const [approvalPrompt, setApprovalPrompt] = useState<ApprovalPrompt | null>(null)
  // Stale guard: approvalPrompt is global (not session-gated); auto-dismiss when
  // the active session or the live run for that session no longer matches.
  useEffect(() => {
    if (!approvalPrompt) return
    const live = liveRunRef.current.get(approvalPrompt.sessionId)
    if (
      approvalPrompt.sessionId !== store.activeSessionId ||
      (live !== undefined && live !== approvalPrompt.runId)
    ) {
      setApprovalPrompt(null)
    }
  }, [approvalPrompt, store.activeSessionId])
  const todoBySessionRef = useRef(new Map<string, TodoSnapshot>())
  const [todoTick, setTodoTick] = useState(0)
type SubagentSnapshotWithRun = SubagentSnapshot & { runId?: string }
  const subagentBySessionRef = useRef(new Map<string, SubagentSnapshotWithRun>())
  const [subagentTick, setSubagentTick] = useState(0)

  const running = store.sessions.find((s) => s.id === store.activeSessionId)?.running ?? false

  // GC todo snapshot map when sessions are deleted
  useEffect(() => {
    const ids = new Set(store.sessions.map((s) => s.id))
    let changed = false
    for (const k of todoBySessionRef.current.keys()) {
      if (!ids.has(k)) {
        todoBySessionRef.current.delete(k)
        changed = true
      }
    }
    let subChanged = false
    for (const k of subagentBySessionRef.current.keys()) {
      if (!ids.has(k)) {
        subagentBySessionRef.current.delete(k)
        subChanged = true
      }
    }
    let askChanged = false
    for (const k of askUserBySessionRef.current.keys()) {
      if (!ids.has(k)) {
        askUserBySessionRef.current.delete(k)
        askChanged = true
      }
    }
    // GC queue map
    for (const k of queueRef.current.keys()) {
      if (!ids.has(k)) {
        queueRef.current.delete(k)
        drainLockRef.current.delete(k)
      }
    }
    if (changed) setTodoTick((t) => t + 1)
    if (subChanged) setSubagentTick((t) => t + 1)
    if (askChanged) setAskUserTick((t) => t + 1)
  }, [store.sessions])

  // Sole onAgentLog subscriber (AGENTS.md)
  useEffect(() => {
    if (unsubRef.current) return
    unsubRef.current = window.api.onAgentLog((payload) => {
      const event = payload as AgentEvent
      if (!event.sessionId || !event.runId) return
      const runKey = `${event.sessionId}:${event.runId}`
      const live = liveRunRef.current.get(event.sessionId)
      if (event.kind === 'todo' && Array.isArray(event.tasks)) {
        // Drop superseded-run snapshots (same guard as subagent events).
        if (live && event.runId !== live) return
        todoBySessionRef.current.set(event.sessionId, {
          tasks: event.tasks,
          nextId: event.nextId ?? 0,
          ts: event.ts,
        })
        setTodoTick((t) => t + 1)
        return
      }
      if (event.kind === 'subagent' && Array.isArray(event.agents)) {
        // Drop superseded-run snapshots (same guard as terminal assistant events).
        if (live && event.runId !== live) return
        const stored = subagentBySessionRef.current.get(event.sessionId)
        // Keep a cancelled run's records until the new run actually spawns its
        // own — a fresh-run empty wipe must not clobber a non-empty snapshot.
        if (
          event.agents.length === 0 &&
          stored &&
          stored.agents.length > 0 &&
          stored.runId !== event.runId
        ) {
          return
        }
        subagentBySessionRef.current.set(event.sessionId, {
          agents: event.agents,
          ts: event.ts,
          runId: event.runId,
        })
        setSubagentTick((t) => t + 1)
        return
      }
      if (event.kind === 'user_message' && event.text) {
        const sid = event.sessionId
        const cur = storeRef.current.sessions.find((s) => s.id === sid)
        const last = cur && cur.messages[cur.messages.length - 1]
        // Composer appends the same text locally before agent:run — dedupe.
        if (last && last.role === 'user' && last.content === event.text) return
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: {
            id: uuid(),
            role: 'user',
            content: event.text,
            createdAt: event.ts || Date.now(),
            runId: event.runId,
          },
        })
        // Remote runs (QQ plugin / automations) never trigger the composer's
        // rename — name the session from the first user message here.
        const trimmed = event.text.trim()
        if (trimmed && cur) {
          const defaultTitles = new Set([
            t('zh', 'task.defaultTitle'),
            t('en', 'task.defaultTitle'),
            '新会话',
          ])
          if (defaultTitles.has(cur.title)) {
            dispatch({ type: 'session/rename', sessionId: sid, title: trimmed.slice(0, 24) })
          }
        }
        return
      }
      if (event.kind === 'ask_user_answered' && event.requestId) {
        for (const [k, v] of askUserBySessionRef.current) {
          if (v.requestId === event.requestId) {
            askUserBySessionRef.current.delete(k)
            setAskUserTick((t) => t + 1)
            break
          }
        }
        return
      }
      if (event.kind === 'ask_user' && event.requestId && event.askKind && event.title) {
        liveRunRef.current.set(event.sessionId, event.runId)
        askUserBySessionRef.current.set(event.sessionId, {
          requestId: event.requestId,
          sessionId: event.sessionId,
          runId: event.runId,
          askKind: event.askKind,
          title: event.title,
          options: event.options,
          placeholder: event.placeholder,
          message: event.message,
        })
        setAskUserTick((t) => t + 1)
        return
      }
      if (event.kind === 'approval' && event.requestId && event.call?.name) {
        liveRunRef.current.set(event.sessionId, event.runId)
        setApprovalPrompt({
          requestId: event.requestId,
          sessionId: event.sessionId,
          runId: event.runId,
          createdAt: event.ts,
          toolName: event.call.name,
          args: event.call.args,
          risk: event.risk,
          title: event.title,
        })
        return
      }
      if ((event.kind as string) === 'approval-expired' && event.requestId) {
        // Mark the modal expired so it closes itself and shows the notice once.
        setApprovalPrompt((cur) =>
          cur && cur.requestId === event.requestId ? { ...cur, expired: true } : cur,
        )
        return
      }
      if (event.kind === 'follow_ups') {
        if (!event.options?.length) return
        // Stale guard: only attach to the last assistant in this session
        const msgs = storeRef.current.sessions.find((s) => s.id === event.sessionId)?.messages ?? []
        const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant')
        if (!lastAsst || lastAsst.runId !== event.runId) return
        // Clean options: non-empty strings, max 3
        const cleaned = event.options
          .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
          .map((o) => o.trim())
          .slice(0, 3)
        if (cleaned.length === 0) return
        dispatch({
          type: 'message/update',
          sessionId: event.sessionId,
          messageId: lastAsst.id,
          followUps: cleaned,
          silent: true,
        })
        return
      }
      if (
        event.kind === 'tool_start' ||
        event.kind === 'tool_end' ||
        event.kind === 'assistant_thinking' ||
        event.kind === 'assistant_text'
      ) {
        // Sealed = already terminalized; never open a second assistant unit for late deltas.
        if (sealedRunRef.current.has(runKey)) return
        if (live && live !== event.runId) {
          return // superseded run progress
        }
        liveRunRef.current.set(event.sessionId, event.runId)
      } else if (
        (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') &&
        live &&
        live !== event.runId
      ) {
        return // superseded run
      }
      // skip duplicate terminal bubble if onSend sync-return already handled this session.
      // Still force running:false + clean liveRun — never leave composer locked.
      if (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') {
        if (terminalSyncRef.current.has(event.sessionId)) {
          // finalize stream/duration; skip duplicate system bubble
          const mapped =
            event.kind === 'error' && cancelIntentRef.current.has(event.sessionId)
              ? ({ ...event, kind: 'cancelled' as const } satisfies AgentEvent)
              : event
          applyAgentEvent(mapped, dispatch, streamMsgRef.current, localeRef.current, { skipIfReplay: true })
          sealedRunRef.current.add(runKey)
          if (liveRunRef.current.get(event.sessionId) === event.runId) {
            liveRunRef.current.delete(event.sessionId)
          }
          terminalSyncRef.current.delete(event.sessionId)
          cancelIntentRef.current.delete(event.sessionId)
          terminalLiveRef.current.add(event.sessionId)
          const ap1 = askUserBySessionRef.current.get(event.sessionId)
          if (ap1 && ap1.runId === event.runId) {
            askUserBySessionRef.current.delete(event.sessionId)
            setAskUserTick((t) => t + 1)
          }
          setApprovalPrompt((cur) =>
            cur && cur.sessionId === event.sessionId && cur.runId === event.runId ? null : cur,
          )
          void syncSessionBusy(event.sessionId, dispatch, localBusy(event.sessionId))
          return
        }
      }
      // User hit Stop: main may still emit kind:error (stale process / race).
      // Prefer cancelled bubble over "模型调用失败".
      const mapped =
        event.kind === 'error' && cancelIntentRef.current.has(event.sessionId)
          ? ({ ...event, kind: 'cancelled' as const } satisfies AgentEvent)
          : event
      applyAgentEvent(mapped, dispatch, streamMsgRef.current, localeRef.current)
      if (mapped.kind === 'done' || mapped.kind === 'error' || mapped.kind === 'cancelled') {
        sealedRunRef.current.add(runKey)
        cancelIntentRef.current.delete(mapped.sessionId)
        terminalLiveRef.current.add(mapped.sessionId)
        if (liveRunRef.current.get(event.sessionId) === event.runId) {
          liveRunRef.current.delete(event.sessionId)
        }
        const ap2 = askUserBySessionRef.current.get(mapped.sessionId)
        if (ap2 && ap2.runId === mapped.runId) {
          askUserBySessionRef.current.delete(mapped.sessionId)
          setAskUserTick((t) => t + 1)
        }
        setApprovalPrompt((cur) =>
          cur && cur.sessionId === event.sessionId && cur.runId === event.runId ? null : cur,
        )
        void syncSessionBusy(mapped.sessionId, dispatch, localBusy(mapped.sessionId))
      }
    })
    return () => {
      unsubRef.current?.()
      unsubRef.current = null
    }
  }, [dispatch])

  // Reattach: when active session changes, pull ring buffer + sync running flag
  useEffect(() => {
    const sid = store.activeSessionId
    if (!sid) return
    let cancelled = false
    ;(async () => {
      try {
        const res = (await window.api.agentSubscribe({ sessionId: sid })) as {
          ok?: boolean
          value?: {
            status: string
            runId?: string
            events?: AgentEvent[]
            queueLength?: number
            busy?: boolean
          }
        }
        if (cancelled || !res?.ok || !res.value) return
        const {
          status,
          runId,
          events = [],
          queueLength = 0,
          busy,
        } = res.value
        // idle must NOT clear local running during kickoff. Busy = run OR queue.
        const isBusy =
          kickoffRef.current.has(sid) ||
          drainLockRef.current.has(sid) ||
          (queueRef.current.get(sid)?.length ?? 0) > 0 ||
          (typeof busy === 'boolean'
            ? busy
            : status === 'running' || queueLength > 0)
        if (isBusy) {
          const ci = cancelIntentRef.current.get(sid)
          if (ci === undefined || Date.now() - ci >= 2000) {
            dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
          }
          if (runId) liveRunRef.current.set(sid, runId)
        } else if (status === 'done' || status === 'error' || status === 'cancelled') {
          if (!kickoffRef.current.has(sid)) {
            dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
          }
        } else if (status === 'idle') {
          // Sticky unlock: main has no run and no queue. Skip wipe during kickoff.
          if (!sendLockRef.current && !kickoffRef.current.has(sid)) {
            const local = storeRef.current.sessions.find((s) => s.id === sid)
            if (local?.running) {
              dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
            }
          }
        }
        // Replay guard: skip if local UI already has this run's content.
        const key = runId ? `${sid}:${runId}` : sid
        if (replayedRunRef.current.has(key)) return
        const msgs = storeRef.current.sessions.find((s) => s.id === sid)?.messages ?? []

        // Find last user index for legacy fallback
        let lastUserIdx = -1
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role === 'user') {
            lastUserIdx = i
            break
          }
        }

        // Local assistant exists for this runId, or any assistant after last user (legacy)
        const localAssistantExists =
          runId
            ? msgs.some((m) => m.role === 'assistant' && m.runId === runId)
            : lastUserIdx >= 0 &&
              msgs.some((m, i) => i > lastUserIdx && m.role === 'assistant')

        const isLive = runId ? streamMsgRef.current.has(`${sid}:${runId}`) : false
        const isTerminal = status === 'done' || status === 'error' || status === 'cancelled'
        // thinking-only runs (empty content) must still skip replay
        const terminalHasContent =
          isTerminal &&
          lastUserIdx >= 0 &&
          msgs.some(
            (m, i) =>
              i > lastUserIdx &&
              m.role === 'assistant' &&
              (m.content.length > 0 || (m.thinking?.length ?? 0) > 0),
          )

        const shouldSkip =
          localAssistantExists ||
          isLive ||
          terminalHasContent ||
          events.length === 0

        // Extract last todo/subagent snapshot regardless of skip guard
        let lastTodo: AgentEvent | undefined
        let lastSubagent: AgentEvent | undefined
        let lastFollowUps: AgentEvent | undefined
        let lastAskUser: AgentEvent | undefined
        for (const ev of events) {
          if (ev.kind === 'todo' && Array.isArray(ev.tasks)) lastTodo = ev
          if (ev.kind === 'subagent' && Array.isArray(ev.agents)) lastSubagent = ev
          if (ev.kind === 'follow_ups') lastFollowUps = ev
          if (ev.kind === 'ask_user' && ev.requestId && ev.askKind && ev.title) lastAskUser = ev
        }
        if (lastTodo) {
          todoBySessionRef.current.set(sid, {
            tasks: lastTodo.tasks!,
            nextId: lastTodo.nextId ?? 0,
            ts: lastTodo.ts,
          })
          setTodoTick((t) => t + 1)
        }
        if (lastSubagent) {
          subagentBySessionRef.current.set(sid, {
            agents: lastSubagent.agents!,
            ts: lastSubagent.ts,
          })
          setSubagentTick((t) => t + 1)
        }
        if (lastAskUser && !isTerminal) {
          askUserBySessionRef.current.set(sid, {
            requestId: lastAskUser.requestId!,
            sessionId: sid,
            runId: lastAskUser.runId,
            askKind: lastAskUser.askKind!,
            title: lastAskUser.title!,
            options: lastAskUser.options,
            placeholder: lastAskUser.placeholder,
            message: lastAskUser.message,
          })
          setAskUserTick((t) => t + 1)
        }
        if (lastFollowUps && lastFollowUps.options?.length && !shouldSkip) {
          // Replay follow_ups onto the last assistant (same runId guard as live path)
          const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant')
          if (lastAsst && lastAsst.runId === lastFollowUps.runId) {
            const cleaned = lastFollowUps.options
              .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
              .map((o) => o.trim())
              .slice(0, 3)
            if (cleaned.length > 0) {
              dispatch({
                type: 'message/update',
                sessionId: sid,
                messageId: lastAsst.id,
                followUps: cleaned,
                silent: true,
              })
            }
          }
        }

        if (shouldSkip) {
          replayedRunRef.current.add(key)
          if (isTerminal && runId) sealedRunRef.current.add(`${sid}:${runId}`)
          // Mid-run rebind: running + local assistant → rebind streamMsg so live
          // deltas continue the existing bubble instead of appending a new one.
          if (status === 'running' && localAssistantExists && runId) {
            const lastAsst = [...msgs]
              .reverse()
              .find((m) => m.role === 'assistant' && m.runId === runId)
            if (lastAsst && !streamMsgRef.current.has(`${sid}:${runId}`)) {
              streamMsgRef.current.set(`${sid}:${runId}`, {
                messageId: lastAsst.id,
                text: lastAsst.content,
                thinking: lastAsst.thinking ?? '',
                firstTextTs: lastAsst.createdAt,
                runId
              })
            }
          }
          return
        }

        for (const ev of events) {
          applyAgentEvent(ev, dispatch, streamMsgRef.current, localeRef.current, {
            skipIfReplay: true,
            silent: true,
          })
        }
        if (isTerminal && runId) sealedRunRef.current.add(`${sid}:${runId}`)
        replayedRunRef.current.add(key)
      } catch {
        // ignore subscribe failures (main not ready)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [store.activeSessionId, dispatch])

  // ---- Queue helpers ----
  const MAX_QUEUE = 8

  const enqueueFollowUp = (
    sid: string,
    text: string,
    attachments?: Attachment[],
    knowledgeBases?: { id: string; name: string }[],
    kbSegments?: KBTextSegment[],
    mounts?: Record<string, unknown>,
  ): boolean => {
    const q = queueRef.current.get(sid) ?? []
    if (q.length >= MAX_QUEUE) return false
    const entry: QueuedMessage = {
      id: uuid(),
      text,
      createdAt: Date.now(),
      ...(attachments?.length ? { attachments } : {}),
      ...(knowledgeBases?.length ? { knowledgeBases } : {}),
      ...(kbSegments?.length ? { kbSegments } : {}),
      ...(mounts && Object.keys(mounts).length ? { mounts } : {}),
    }
    queueRef.current.set(sid, [...q, entry])
    bumpQueue()
    return true
  }

  const clearSessionQueue = (sid: string): void => {
    queueRef.current.delete(sid)
    drainLockRef.current.delete(sid)
    bumpQueue()
  }

  // ---- tryDrainQueue (plain, uses refs) ----
  const tryDrainQueue = async (sid: string): Promise<void> => {
    if (drainLockRef.current.has(sid)) return
    // Do NOT gate on session.running — runOne finally still has running=true until
    // async syncSessionBusy; kickoffRef is the in-flight guard (cleared before drain).
    if (kickoffRef.current.has(sid)) return
    const q = queueRef.current.get(sid)
    if (!q || q.length === 0) return
    const next = q[0]
    if (!next.text.trim()) {
      // drop empty entry, retry
      const rest = q.slice(1)
      queueRef.current.set(sid, rest)
      bumpQueue()
      await tryDrainQueue(sid)
      return
    }
    // Sync claim: lock + shift before await
    drainLockRef.current.add(sid)
    const shifted = q.slice(1)
    queueRef.current.set(sid, shifted)
    bumpQueue()
    try {
      await runOne(sid, next.text, next.mounts ? { mounts: next.mounts } : undefined, next.attachments, next.knowledgeBases, next.kbSegments)
    } finally {
      drainLockRef.current.delete(sid)
      // Continue serial drain. Do NOT compare runGen — runOne always bumps gen.
      // Stop path sets cancelIntent + clears queue; that alone stops the chain.
      // Nested tryDrain from runOne finally is no-op while lock held; we own continue here.
      if (!cancelIntentRef.current.has(sid)) {
        await tryDrainQueue(sid)
      }
    }
  }

  // ---- runOne = current onSend body, extracted for drain reuse ----
  const runOne = async (
    sid: string,
    text: string,
    opts?: {
      modelOverride?: import('../types/session').ModelOverride | null
      mounts?: Record<string, unknown>
    },
    attachments?: Attachment[],
    knowledgeBases?: { id: string; name: string }[],
    kbSegments?: KBTextSegment[],
  ): Promise<void> => {
    dispatch({
      type: 'message/append',
      sessionId: sid,
      message: {
        id: uuid(),
        role: 'user',
        content: text,
        createdAt: Date.now(),
        ...(attachments?.length ? { attachments } : {}),
        ...(knowledgeBases?.length ? { knowledgeBases } : {}),
        ...(kbSegments?.length ? { kbSegments } : {}),
      },
    })

    // Clear followUps on all assistant messages in this session (new turn started)
    const curMsgs = storeRef.current.sessions.find((s) => s.id === sid)?.messages ?? []
    for (const m of curMsgs) {
      if (m.role === 'assistant' && m.followUps) {
        dispatch({
          type: 'message/update',
          sessionId: sid,
          messageId: m.id,
          followUps: null,
          silent: true,
        })
      }
    }

    // New user send supersedes cancel intent — must show running immediately.
    cancelIntentRef.current.delete(sid)
    const prevStopTimer = stopTimerRef.current.get(sid)
    if (prevStopTimer !== undefined) {
      window.clearTimeout(prevStopTimer)
      stopTimerRef.current.delete(sid)
    }
    const runGen = (runGenRef.current.get(sid) ?? 0) + 1
    runGenRef.current.set(sid, runGen)
    dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
    terminalSyncRef.current.delete(sid)
    terminalLiveRef.current.delete(sid)
    liveRunRef.current.delete(sid)
    kickoffRef.current.add(sid)

    // Ensure per-session disk folder before agent:run
    try {
      const dirRes = (await window.api.sessionEnsureDir({
        sessionId: sid,
        firstMessage: text,
      })) as {
        ok?: boolean
        message?: string
        value?: { relativeDir: string; createdDate: string; folderName: string }
      }
      if (dirRes?.ok && dirRes.value) {
        dispatch({
          type: 'session/setDir',
          sessionId: sid,
          sessionDir: dirRes.value.relativeDir,
          createdDate: dirRes.value.createdDate,
          folderName: dirRes.value.folderName,
        })
      } else {
        const cur2 = storeRef.current
        const sess2 = cur2.sessions.find((s) => s.id === sid)
        if (!sess2?.sessionDir) {
          dispatch({
            type: 'message/append',
            sessionId: sid,
            message: {
              id: uuid(),
              role: 'system',
              content: dirRes?.message ?? t(localeRef.current, 'chat.failed'),
              createdAt: Date.now(),
            },
          })
          kickoffRef.current.delete(sid)
          dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
          if (!cancelIntentRef.current.has(sid)) void tryDrainQueue(sid)
          return
        }
      }
    } catch {
      const cur2 = storeRef.current
      const sess2 = cur2.sessions.find((s) => s.id === sid)
      if (!sess2?.sessionDir) {
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: {
            id: uuid(),
            role: 'system',
            content: t(localeRef.current, 'chat.failed'),
            createdAt: Date.now(),
          },
        })
        kickoffRef.current.delete(sid)
        dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
        if (!cancelIntentRef.current.has(sid)) void tryDrainQueue(sid)
        return
      }
    }

    try {
      const cur3 = storeRef.current
      const session = cur3.sessions.find((s) => s.id === sid)
      const mo = opts?.modelOverride ?? session?.modelOverride ?? undefined
      const permissionMode = session?.permissionMode ?? 'default'
      const mounts = opts?.mounts
      if (mo?.providerId && mo?.modelId) {
        setLastChatModelRef.current({
          providerId: mo.providerId,
          modelId: mo.modelId,
        })
      }
      const goal = text
      // Warm the sandbox worker pool BEFORE agent:run so the first reply reuses
      // a pre-spawned worker instead of paying the full cold-start (spawn +
      // icacls + egress + pi import) on the critical path. agent:warmup now
      // resolves when the pooled worker is ready (or fails open). Fire-and-forget
      // callers (composer focus) still just pre-warm; this await guarantees the
      // pool is ready exactly when Send needs it. No-op on non-Windows / non-sandbox.
      try {
        const api = (window.api as {
          agentWarmup?: (p: {
            sessionId: string
            modelOverride?: { providerId: string; modelId: string }
            mounts?: Record<string, unknown>
          }) => Promise<{ ok?: boolean; ready?: boolean }>
        })?.agentWarmup
        if (typeof api === 'function') {
          await api({
            sessionId: sid,
            ...(mo?.providerId && mo?.modelId ? { modelOverride: mo } : {}),
            ...(mounts && Object.keys(mounts).length ? { mounts } : {}),
          })
        }
      } catch {
        // warmup is best-effort — never block Send on a warmup failure
      }
      const res = (await window.api.agentRun({
        sessionId: sid,
        goal,
        modelOverride: mo,
        permissionMode,
        ...(mounts && Object.keys(mounts).length ? { mounts } : {}),
        attachments: attachments?.map((a) => ({ name: a.name, relPath: a.relPath, size: a.size })),
      })) as {
        ok?: boolean
        message?: string
        fatiaoCode?: string
      }
      if (runGenRef.current.get(sid) !== runGen) return
      if (res && res.ok === false) {
        if (cancelIntentRef.current.has(sid)) {
          if (!terminalLiveRef.current.has(sid)) {
            terminalSyncRef.current.add(sid)
            dispatch({
              type: 'message/append',
              sessionId: sid,
              message: {
                id: uuid(),
                role: 'system',
                content: t(localeRef.current, 'chat.cancelled'),
                createdAt: Date.now(),
              },
            })
          }
        } else {
          terminalSyncRef.current.add(sid)
          if (!terminalLiveRef.current.has(sid)) {
            dispatch({
              type: 'message/append',
              sessionId: sid,
              message: {
                id: uuid(),
                role: 'system',
                content: friendlyAgentError(localeRef.current, res),
                createdAt: Date.now(),
              },
            })
          }
        }
      }
    } catch (err) {
      if (runGenRef.current.get(sid) !== runGen) return
      if (cancelIntentRef.current.has(sid)) {
        if (!terminalLiveRef.current.has(sid)) {
          terminalSyncRef.current.add(sid)
          dispatch({
            type: 'message/append',
            sessionId: sid,
            message: {
              id: uuid(),
              role: 'system',
              content: t(localeRef.current, 'chat.cancelled'),
              createdAt: Date.now(),
            },
          })
        }
      } else {
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: {
            id: uuid(),
            role: 'system',
            content: friendlyAgentError(localeRef.current, {
              message: err instanceof Error ? err.message : undefined,
            }),
            createdAt: Date.now(),
          },
        })
      }
    } finally {
      if (runGenRef.current.get(sid) === runGen) {
        kickoffRef.current.delete(sid)
        liveRunRef.current.delete(sid)
        void syncSessionBusy(sid, dispatch, localBusy(sid))
        // Drain queue after terminal (unless cancelled or gen bumped)
        if (!cancelIntentRef.current.has(sid)) {
          void tryDrainQueue(sid)
        }
      }
    }
  }

  // ---- editAndRerun: edit a user message in place, truncate after it, restart run ----
  // Replicates runOne tail (ensureDir + agentRun + bookkeeping) minus the user-message
  // append; passes editLastUser:true so main re-parents the pi-sessions leaf.
  const editAndRerun = async (
    sessionId: string,
    messageId: string,
    newContent: string,
    editKbIds?: string[],
    editKbSegments?: KBTextSegment[],
    editKbNames?: { id: string; name: string }[],
  ): Promise<void> => {
    const trimmed = newContent.trim()
    if (!trimmed) return

    // Running guard: never truncate while this session has an in-flight run — throw
    // so the caller keeps the edit open and shows feedback. Mirrors onSend's isBusy
    // gate (runOne has no guard).
    const sess = storeRef.current.sessions.find((s) => s.id === sessionId)
    const isBusy =
      sess?.running ||
      kickoffRef.current.has(sessionId) ||
      drainLockRef.current.has(sessionId)
    if (isBusy) throw new Error('E_SESSION_RUNNING')

    // Drop pending queue entries — they reference context truncation will remove.
    clearSessionQueue(sessionId)

    // Clear followUps on all assistant messages in this session (new turn started) —
    // same parity as runOne so stale chips don't survive on earlier messages.
    const curMsgs = sess?.messages ?? []
    for (const m of curMsgs) {
      if (m.role === 'assistant' && m.followUps) {
        dispatch({
          type: 'message/update',
          sessionId,
          messageId: m.id,
          followUps: null,
          silent: true,
        })
      }
    }

    // Attachment context is forwarded to the agent as payload; goal stays text-only.
    const editedAtts = sess?.messages.find((m) => m.id === messageId)?.attachments
    const goal = trimmed

    // New user send supersedes cancel intent — must show running immediately.
    cancelIntentRef.current.delete(sessionId)
    const prevStopTimer = stopTimerRef.current.get(sessionId)
    if (prevStopTimer !== undefined) {
      window.clearTimeout(prevStopTimer)
      stopTimerRef.current.delete(sessionId)
    }
    const runGen = (runGenRef.current.get(sessionId) ?? 0) + 1
    runGenRef.current.set(sessionId, runGen)
    dispatch({ type: 'agent/setRunning', running: true, sessionId })
    terminalSyncRef.current.delete(sessionId)
    terminalLiveRef.current.delete(sessionId)
    liveRunRef.current.delete(sessionId)
    kickoffRef.current.add(sessionId)

    // Ensure per-session disk folder before agent:run
    try {
      const dirRes = (await window.api.sessionEnsureDir({
        sessionId,
        firstMessage: trimmed,
      })) as {
        ok?: boolean
        message?: string
        value?: { relativeDir: string; createdDate: string; folderName: string }
      }
      if (dirRes?.ok && dirRes.value) {
        dispatch({
          type: 'session/setDir',
          sessionId,
          sessionDir: dirRes.value.relativeDir,
          createdDate: dirRes.value.createdDate,
          folderName: dirRes.value.folderName,
        })
      } else {
        const cur2 = storeRef.current
        const sess2 = cur2.sessions.find((s) => s.id === sessionId)
        if (!sess2?.sessionDir) {
          dispatch({
            type: 'message/append',
            sessionId,
            message: {
              id: uuid(),
              role: 'system',
              content: dirRes?.message ?? t(localeRef.current, 'chat.failed'),
              createdAt: Date.now(),
            },
          })
          kickoffRef.current.delete(sessionId)
          dispatch({ type: 'agent/setRunning', running: false, sessionId })
          if (!cancelIntentRef.current.has(sessionId)) void tryDrainQueue(sessionId)
          return
        }
      }
    } catch {
      const cur2 = storeRef.current
      const sess2 = cur2.sessions.find((s) => s.id === sessionId)
      if (!sess2?.sessionDir) {
        dispatch({
          type: 'message/append',
          sessionId,
          message: {
            id: uuid(),
            role: 'system',
            content: t(localeRef.current, 'chat.failed'),
            createdAt: Date.now(),
          },
        })
        kickoffRef.current.delete(sessionId)
        dispatch({ type: 'agent/setRunning', running: false, sessionId })
        if (!cancelIntentRef.current.has(sessionId)) void tryDrainQueue(sessionId)
        return
      }
    }

    // Only now that ensureDir resolved (or the session already owns a dir) may we
    // mutate + truncate — a failed ensureDir must not leave the renderer truncated
    // with no run.
    dispatch({
      type: 'message/update',
      sessionId,
      messageId,
      content: newContent,
      ...(editKbSegments?.length ? { kbSegments: editKbSegments } : { kbSegments: null }),
      ...(editKbNames?.length ? { knowledgeBases: editKbNames } : { knowledgeBases: null }),
    })
    dispatch({ type: 'message/truncateAfter', sessionId, id: messageId })

    try {
      const cur3 = storeRef.current
      const session = cur3.sessions.find((s) => s.id === sessionId)
      const mo = session?.modelOverride ?? undefined
      const permissionMode = session?.permissionMode ?? 'default'
      const kbIds = editKbIds ?? getKbIds(session)
      // Carry session mounts (kb + any plugin mounts) and re-pin kb.
      const mounts: Record<string, unknown> = { ...(session?.mounts ?? {}), kb: kbIds }
      if (mo?.providerId && mo?.modelId) {
        setLastChatModelRef.current({
          providerId: mo.providerId,
          modelId: mo.modelId,
        })
      }
      const res = (await window.api.agentRun({
        sessionId,
        goal,
        modelOverride: mo,
        permissionMode,
        editLastUser: true,
        ...(Object.keys(mounts).length ? { mounts } : {}),
        attachments: editedAtts?.map((a) => ({ name: a.name, relPath: a.relPath, size: a.size })),
      })) as {
        ok?: boolean
        message?: string
        fatiaoCode?: string
      }
      if (runGenRef.current.get(sessionId) !== runGen) return
      if (res && res.ok === false) {
        if (cancelIntentRef.current.has(sessionId)) {
          if (!terminalLiveRef.current.has(sessionId)) {
            terminalSyncRef.current.add(sessionId)
            dispatch({
              type: 'message/append',
              sessionId,
              message: {
                id: uuid(),
                role: 'system',
                content: t(localeRef.current, 'chat.cancelled'),
                createdAt: Date.now(),
              },
            })
          }
        } else {
          terminalSyncRef.current.add(sessionId)
          if (!terminalLiveRef.current.has(sessionId)) {
            dispatch({
              type: 'message/append',
              sessionId,
              message: {
                id: uuid(),
                role: 'system',
                content: friendlyAgentError(localeRef.current, res),
                createdAt: Date.now(),
              },
            })
          }
        }
      }
    } catch (err) {
      if (runGenRef.current.get(sessionId) !== runGen) return
      if (cancelIntentRef.current.has(sessionId)) {
        if (!terminalLiveRef.current.has(sessionId)) {
          terminalSyncRef.current.add(sessionId)
          dispatch({
            type: 'message/append',
            sessionId,
            message: {
              id: uuid(),
              role: 'system',
              content: t(localeRef.current, 'chat.cancelled'),
              createdAt: Date.now(),
            },
          })
        }
      } else {
        dispatch({
          type: 'message/append',
          sessionId,
          message: {
            id: uuid(),
            role: 'system',
            content: friendlyAgentError(localeRef.current, {
              message: err instanceof Error ? err.message : undefined,
            }),
            createdAt: Date.now(),
          },
        })
      }
    } finally {
      if (runGenRef.current.get(sessionId) === runGen) {
        kickoffRef.current.delete(sessionId)
        liveRunRef.current.delete(sessionId)
        void syncSessionBusy(sessionId, dispatch, localBusy(sessionId))
        // Drain queue after terminal (unless cancelled or gen bumped)
        if (!cancelIntentRef.current.has(sessionId)) {
          void tryDrainQueue(sessionId)
        }
      }
    }
  }

  // ---- onSend: route to enqueue or runOne. Returns false if queue full (composer keeps text). ----
  const onSend = useCallback(
    async (
      text: string,
      opts?: {
        modelOverride?: import('../types/session').ModelOverride | null
        permissionMode?: SessionPermissionMode
        attachments?: Attachment[]
        knowledgeBases?: { id: string; name: string }[]
        kbSegments?: KBTextSegment[]
        mounts?: Record<string, unknown>
      },
      attachments?: Attachment[],
    ): Promise<boolean> => {
      const trimmed = text.trim()
      const atts = attachments ?? opts?.attachments
      if (!trimmed && !atts?.length) return false
      if (sendLockRef.current) return false
      sendLockRef.current = true

      const cur = storeRef.current
      let sid = cur.activeSessionId

      const justCreated = !sid
      const mo = opts?.modelOverride
      if (!sid) {
        sid = uuid()
        dispatch({ type: 'session/create', sessionId: sid, modelOverride: mo ?? null })
        // Do NOT copy send-time KB ids onto the session. That field is the
        // composer draft; writing it here remounts chips in ChatComposer after
        // NewTaskPage unmounts. The run reads ids from opts / knowledgeBases.
        if (opts?.permissionMode) {
          dispatch({ type: 'session/setPermissionMode', sessionId: sid, permissionMode: opts.permissionMode })
        }
      } else if (mo) {
        dispatch({ type: 'session/setModelOverride', sessionId: sid, modelOverride: mo })
      }

      if (justCreated) {
        dispatch({ type: 'session/rename', sessionId: sid, title: trimmed.slice(0, 24) })
      } else {
        const session = cur.sessions.find((s) => s.id === sid)
        const defaultTitles = new Set([
          t('zh', 'task.defaultTitle'),
          t('en', 'task.defaultTitle'),
          '新会话',
        ])
        if (session && defaultTitles.has(session.title)) {
          dispatch({ type: 'session/rename', sessionId: sid, title: trimmed.slice(0, 24) })
        }
      }

      sendLockRef.current = false

      // New session → always runOne (no queue before session exists)
      if (justCreated) {
        await runOne(sid, trimmed, opts, atts, opts?.knowledgeBases, opts?.kbSegments)
        return true
      }

      // Existing session: enqueue if running/kickoff/drainLock
      const cur2 = storeRef.current
      const session = cur2.sessions.find((s) => s.id === sid)
      const isBusy =
        session?.running ||
        kickoffRef.current.has(sid) ||
        drainLockRef.current.has(sid)

      if (isBusy) {
        return enqueueFollowUp(sid, trimmed, atts, opts?.knowledgeBases, opts?.kbSegments, opts?.mounts)
      }

      // Idle but strip non-empty (stuck/orphan): never jump FIFO — enqueue + kick drain.
      const pending = queueRef.current.get(sid)
      if (pending && pending.length > 0) {
        const ok = enqueueFollowUp(sid, trimmed, atts, opts?.knowledgeBases, opts?.kbSegments, opts?.mounts)
        if (ok) void tryDrainQueue(sid)
        return ok
      }

      // Idle → runOne directly
      await runOne(sid, trimmed, opts, atts, opts?.knowledgeBases, opts?.kbSegments)
      return true
    },
    [dispatch],
  )

  const onStop = useCallback(() => {
    const cur = storeRef.current
    const sid = cur.activeSessionId
    if (!sid) return
    // Clear renderer queue first — stop means discard pending.
    clearSessionQueue(sid)
    // Allow cancelled agent:log through even if a prior sync fail marked the session.
    terminalSyncRef.current.delete(sid)
    cancelIntentRef.current.set(sid, Date.now())
    // Bump gen so in-flight agentRun finally cannot re-lock a future send.
    const stopGen = (runGenRef.current.get(sid) ?? 0) + 1
    runGenRef.current.set(sid, stopGen)
    // Cancel current only; queue cleared above.
    kickoffRef.current.delete(sid)
    void window.api.agentCancel({ sessionId: sid }).finally(() => {
      if (runGenRef.current.get(sid) !== stopGen) return
      void syncSessionBusy(sid, dispatch, localBusy(sid))
    })
    // Replace prior safety timer (double-stop).
    const prev = stopTimerRef.current.get(sid)
    if (prev !== undefined) window.clearTimeout(prev)
    // Safety net: if still same gen + cancel intent, re-sync busy (queue may remain).
    const timer = window.setTimeout(() => {
      stopTimerRef.current.delete(sid)
      if (runGenRef.current.get(sid) !== stopGen) return
      if (!cancelIntentRef.current.has(sid)) return
      void syncSessionBusy(sid, dispatch, localBusy(sid))
    }, 1500)
    stopTimerRef.current.set(sid, timer)
  }, [dispatch])

  const onAskUserAnswer = useCallback(
    (requestId: string, value: string | boolean | null) => {
      // Clear from map by matching requestId
      for (const [sid, p] of askUserBySessionRef.current) {
        if (p.requestId === requestId) {
          askUserBySessionRef.current.delete(sid)
          setAskUserTick((t) => t + 1)
          break
        }
      }
      void window.api.agentAnswer({ requestId, value })
    },
    [],
  )

  const onApprovalResolve = useCallback(
    (opts: ApprovalResolveOpts) => {
      if ('all' in opts) {
        if (opts.all) {
          setApprovalPrompt((cur) =>
            cur && cur.sessionId === opts.sessionId && cur.runId === opts.runId ? null : cur,
          )
        }
      } else {
        setApprovalPrompt((cur) => (cur?.requestId === opts.requestId ? null : cur))
      }
      void window.api.agentApprove(opts)
    },
    [],
  )

  const updateQueuedMessage = useCallback((id: string, text: string): boolean => {
    const sid = storeRef.current.activeSessionId
    if (!sid) return false
    const trimmed = text.trim()
    if (!trimmed) return false
    const q = queueRef.current.get(sid)
    if (!q) return false
    const idx = q.findIndex((m) => m.id === id)
    if (idx === -1) return false
    const next = [...q]
    next[idx] = { ...next[idx], text: trimmed }
    queueRef.current.set(sid, next)
    bumpQueue()
    return true
  }, [])

  const cancelQueuedMessage = useCallback((id: string): void => {
    const sid = storeRef.current.activeSessionId
    if (!sid) return
    const q = queueRef.current.get(sid)
    if (!q) return
    const idx = q.findIndex((m) => m.id === id)
    if (idx === -1) return
    const next = [...q]
    next.splice(idx, 1)
    if (next.length === 0) {
      queueRef.current.delete(sid)
    } else {
      queueRef.current.set(sid, next)
    }
    bumpQueue()
  }, [])

  // ---- promoteQueuedMessage: pull one queued item out and steer it now ----
  const promoteQueuedMessage = useCallback(
    async (sessionId: string, messageId: string): Promise<boolean> => {
      // per-item dedup: ignore concurrent re-promote of the same queued message
      if (promotingRef.current.has(messageId)) return false
      const q = queueRef.current.get(sessionId)
      if (!q) return false
      const idx = q.findIndex((m) => m.id === messageId)
      if (idx === -1) return false
      const item = q[idx]
      // splice out; preserve original order of the remaining entries
      const rest = [...q]
      rest.splice(idx, 1)
      if (rest.length === 0) {
        queueRef.current.delete(sessionId)
      } else {
        queueRef.current.set(sessionId, rest)
      }
      bumpQueue()
      promotingRef.current.add(messageId)
      const putBack = () => {
        // item was pulled from the queue, so it can never exceed MAX_QUEUE — no cap check
        const cur = queueRef.current.get(sessionId) ?? []
        queueRef.current.set(sessionId, [item, ...cur])
        bumpQueue()
      }
      try {
        const res = await window.api.agentSteer({
          sessionId,
          text: item.text,
          attachments: item.attachments,
        })
        if (res?.ok === true) {
          // Optimistic bubble: the steered text joins the live run at the next inner-loop
          // boundary; show it in the transcript immediately (mirrors runOne's insert shape).
          dispatch({
            type: 'message/append',
            sessionId,
            message: {
              id: uuid(),
              role: 'user',
              content: item.text,
              createdAt: Date.now(),
              ...(item.attachments?.length ? { attachments: item.attachments } : {}),
            },
          })
          return true
        }
        // steer-timeout: worker ack didn't arrive within 30s. The steer may have
        // already been enqueued into the live session, so returning it to the
        // queue would inject the same text twice. Drop it — QueueStrip only
        // refreshes on the return value, so the entry simply disappears.
        if (res?.ok === false && res.reason === 'steer-timeout') return false
        // other rejections (not-streaming / no-active-run / invalid-params) → restore to head
        putBack()
        return false
      } catch {
        // IPC reject or unexpected error → restore to head
        putBack()
        return false
      } finally {
        promotingRef.current.delete(messageId)
      }
    },
    [dispatch],
  )

  // ---- isQueueBusy: mirrors the onSend enqueue gate (idle-residual queues excluded) ----
  const isQueueBusy = useCallback((sessionId: string): boolean => {
    const session = storeRef.current.sessions.find((s) => s.id === sessionId)
    return (
      !!session?.running ||
      kickoffRef.current.has(sessionId) ||
      drainLockRef.current.has(sessionId)
    )
  }, [])

  const activeId = store.activeSessionId
  void todoTick
  void subagentTick
  void queueTick
  void askUserTick
  const todoSnapshot = activeId ? (todoBySessionRef.current.get(activeId) ?? null) : null
  const subagentSnapshot = activeId ? (subagentBySessionRef.current.get(activeId) ?? null) : null
  const askUserPrompt = activeId ? (askUserBySessionRef.current.get(activeId) ?? null) : null

  const messageQueue: QueuedMessage[] = activeId ? (queueRef.current.get(activeId) ?? []) : []

  return {
    onSend,
    editAndRerun,
    onStop,
    running,
    askUserPrompt,
    onAskUserAnswer,
    todoSnapshot,
    subagentSnapshot,
    messageQueue,
    promoteQueuedMessage,
    isQueueBusy,
    updateQueuedMessage,
    cancelQueuedMessage,
    approvalPrompt,
    onApprovalResolve,
  }
}
