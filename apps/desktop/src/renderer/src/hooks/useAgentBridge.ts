import { useCallback, useEffect, useRef, useState } from 'react'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { AgentEvent } from '../../../main/agent/types'
import type { SessionAction } from '../types/session'
import type { AskUserPrompt } from '../chat/AskUserModal'

const uuid = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random()}`
}

type StreamMap = Map<string, { messageId: string; text: string }>

function applyAgentEvent(
  event: AgentEvent,
  dispatch: (a: SessionAction) => void,
  streamMsg: StreamMap,
  locale: AppLocale,
  opts?: { skipIfReplay?: boolean },
): void {
  const sid = event.sessionId
  if (!sid) return

  if (event.kind === 'assistant_text' && event.text) {
    const key = `${sid}:${event.runId}`
    const prev = streamMsg.get(key)
    if (!prev) {
      const messageId = uuid()
      streamMsg.set(key, { messageId, text: event.text })
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: messageId,
          role: 'assistant',
          content: event.text,
          createdAt: event.ts || Date.now()
        }
      })
    } else {
      const next = prev.text + event.text
      streamMsg.set(key, { messageId: prev.messageId, text: next })
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: prev.messageId,
        content: next
      })
    }
    return
  }

  // tool_start: no chat bubble (internal). Artifacts still from tool_end.
  if (event.kind === 'tool_start' && event.call) {
    return
  }

  if (event.kind === 'tool_end' && event.call) {
    // Bind session → workflow after agent authors graph (right panel needs workflowId).
    // tool_end.result may be object (details) or JSON string (content text).
    const toolName = event.call.name.replace(/_/g, '.')
    if (event.ok && (toolName === 'workflow.apply' || toolName === 'workflow.get')) {
      let doc: { id?: string } | null = null
      if (event.result && typeof event.result === 'object') {
        doc = event.result as { id?: string }
      } else if (typeof event.result === 'string') {
        try {
          const parsed = JSON.parse(event.result) as { id?: string }
          if (parsed && typeof parsed === 'object') doc = parsed
        } catch {
          /* not json */
        }
      }
      if (doc && typeof doc.id === 'string' && doc.id.length > 0) {
        dispatch({ type: 'session/setWorkflowId', sessionId: sid, workflowId: doc.id })
      }
    }

    // workflow.run: prefer status/ok/message for readable artifact summary
    let runSummary: string | null = null
    if (toolName === 'workflow.run' && event.result && typeof event.result === 'object') {
      const r = event.result as Record<string, unknown>
      const status = typeof r.status === 'string' ? r.status : ''
      const runOk = typeof r.ok === 'boolean' ? r.ok : !!event.ok
      const msg = typeof r.message === 'string' ? r.message : ''
      runSummary = status
        ? (runOk ? `run ${status}` : `run ${status}: ${msg || 'error'}`)
        : (runOk ? 'run done' : `run error: ${msg || 'unknown'}`)
    }

    // No tool-result chat bubble — right panel only.
    // Prefer message on failure so artifact summary is human-readable.
    const valStr = runSummary ?? (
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
    streamMsg.delete(`${sid}:${event.runId}`)
    // no status bubble — agent text/tools already in chat
    dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
    return
  }

  if (event.kind === 'error' || event.kind === 'cancelled') {
    streamMsg.delete(`${sid}:${event.runId}`)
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
              : (event.message ?? t(locale, 'chat.failed')),
          createdAt: event.ts || Date.now()
        }
      })
    }
    dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
  }
}

export function useAgentBridge() {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const storeRef = useRef(store)
  storeRef.current = store
  const localeRef = useRef(settings.locale)
  localeRef.current = settings.locale

  const unsubRef = useRef<(() => void) | null>(null)
  const streamMsgRef = useRef<StreamMap>(new Map())
  /** Avoid double-painting tool bubbles on reattach when localStorage already has them. */
  const replayedRunRef = useRef(new Set<string>())
  /** Live runId per session — ignore stale terminal events from superseded runs. */
  const liveRunRef = useRef(new Map<string, string>())
  /** Re-entrancy lock — prevent double-submit (Bug 2). */
  const sendLockRef = useRef(false)
  /** Sessions terminalized via live onAgentLog → onSend skips duplicate {ok:false} bubble. */
  const terminalLiveRef = useRef(new Set<string>())
  /** Sessions terminalized via onSend {ok:false} → onAgentLog skips duplicate. */
  const terminalSyncRef = useRef(new Set<string>())
  const [askUserPrompt, setAskUserPrompt] = useState<AskUserPrompt | null>(null)

  const running = store.sessions.find((s) => s.id === store.activeSessionId)?.running ?? false

  // workflow:changed from main apply/get — bind session without waiting for tool_end parse
  useEffect(() => {
    const unsub = window.api.onWorkflowChanged((payload) => {
      const p = payload as { workflowId?: string; sessionId?: string | null }
      if (!p.workflowId || !p.sessionId) return
      dispatch({
        type: 'session/setWorkflowId',
        sessionId: p.sessionId,
        workflowId: p.workflowId,
      })
    })
    return () => {
      unsub()
    }
  }, [dispatch])

  // Sole onAgentLog subscriber (AGENTS.md)
  useEffect(() => {
    if (unsubRef.current) return
    unsubRef.current = window.api.onAgentLog((payload) => {
      const event = payload as AgentEvent
      if (!event.sessionId || !event.runId) return
      const live = liveRunRef.current.get(event.sessionId)
      if (event.kind === 'ask_user' && event.requestId && event.askKind && event.title) {
        liveRunRef.current.set(event.sessionId, event.runId)
        setAskUserPrompt({
          requestId: event.requestId,
          sessionId: event.sessionId,
          runId: event.runId,
          askKind: event.askKind,
          title: event.title,
          options: event.options,
          placeholder: event.placeholder,
          message: event.message,
        })
        return
      }
      if (
        event.kind === 'tool_start' ||
        event.kind === 'tool_end' ||
        event.kind === 'assistant_text'
      ) {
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
          dispatch({ type: 'agent/setRunning', running: false, sessionId: event.sessionId })
          if (liveRunRef.current.get(event.sessionId) === event.runId) {
            liveRunRef.current.delete(event.sessionId)
          }
          // one-shot: allow future runs' terminal events after this drop
          terminalSyncRef.current.delete(event.sessionId)
          return
        }
      }
      applyAgentEvent(event, dispatch, streamMsgRef.current, localeRef.current)
      if (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') {
        terminalLiveRef.current.add(event.sessionId)
        if (liveRunRef.current.get(event.sessionId) === event.runId) {
          liveRunRef.current.delete(event.sessionId)
        }
        setAskUserPrompt((cur) =>
          cur && cur.sessionId === event.sessionId && cur.runId === event.runId ? null : cur,
        )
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
          }
        }
        if (cancelled || !res?.ok || !res.value) return
        const { status, runId, events = [] } = res.value
        // idle must NOT clear local running: onSend creates session → this
        // effect races agent:run beginRun and was wiping running:true.
        if (status === 'running') {
          dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
          if (runId) liveRunRef.current.set(sid, runId)
        } else if (status === 'done' || status === 'error' || status === 'cancelled') {
          dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
        } else if (status === 'idle') {
          // Sticky unlock: main has no run. Safe when not mid-send (sendLock).
          // Fixes reload/switch leaving session.running true with no live agent.
          if (!sendLockRef.current) {
            const local = storeRef.current.sessions.find((s) => s.id === sid)
            if (local?.running) {
              dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
            }
          }
        }
        // Replay only if we have no local tool messages yet for this run (reload gap)
        const key = runId ? `${sid}:${runId}` : sid
        if (replayedRunRef.current.has(key)) return
        const session = storeRef.current.sessions.find((s) => s.id === sid)
        const hasToolMsgs = session?.messages.some(
          (m) => m.role === 'tool-call' || m.role === 'tool-result'
        )
        if (hasToolMsgs || events.length === 0) {
          replayedRunRef.current.add(key)
          return
        }
        for (const ev of events) {
          applyAgentEvent(ev, dispatch, streamMsgRef.current, localeRef.current, {
            skipIfReplay: ev.kind === 'done' || ev.kind === 'error' || ev.kind === 'cancelled'
          })
        }
        replayedRunRef.current.add(key)
      } catch {
        // ignore subscribe failures (main not ready)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [store.activeSessionId, dispatch])

  const onSend = useCallback(
    async (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      // Double-click guard only for kickoff — must NOT span full agent:run await.
      // Holding lock for whole run blocked other sessions' sends (felt like frozen input).
      if (sendLockRef.current) return
      sendLockRef.current = true

      const cur = storeRef.current
      let sid = cur.activeSessionId
      // Same session already running → ignore (composer also blocks send).
      if (sid) {
        const active = cur.sessions.find((s) => s.id === sid)
        if (active?.running) {
          sendLockRef.current = false
          return
        }
      }

      const justCreated = !sid
      if (!sid) {
        sid = uuid()
        dispatch({ type: 'session/create', sessionId: sid })
      }

      // Bug 1 fix: cur is stale after dispatch. New session always has title '新任务'.
      if (justCreated) {
        dispatch({ type: 'session/rename', sessionId: sid, title: trimmed.slice(0, 24) })
      } else {
        const session = cur.sessions.find((s) => s.id === sid)
        if (session && (session.title === '新任务' || session.title === '新会话')) {
          dispatch({ type: 'session/rename', sessionId: sid, title: trimmed.slice(0, 24) })
        }
      }

      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: { id: uuid(), role: 'user', content: trimmed, createdAt: Date.now() }
      })

      dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
      // Fresh run: clear prior terminal mutex + live runId so done/error can clear running.
      // Without this:
      // 1) prior agentRun {ok:false} leaves terminalSyncRef set → next terminal agent:log dropped
      // 2) that drop also skips liveRunRef cleanup → next done treated as superseded
      // Either path leaves ChatComposer disabled={running} forever for the session.
      terminalSyncRef.current.delete(sid)
      terminalLiveRef.current.delete(sid)
      liveRunRef.current.delete(sid)
      sendLockRef.current = false

      // Ensure per-session disk folder before agent:run
      try {
        const dirRes = (await window.api.sessionEnsureDir({
          sessionId: sid,
          firstMessage: trimmed,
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
            dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
            return
          }
          // existing session with sessionDir — proceed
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
          dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
          return
        }
      }

      try {
        const res = (await window.api.agentRun({ sessionId: sid, goal: trimmed })) as {
          ok?: boolean
          message?: string
        }
        // agent:run awaits full run on main. Always unlock composer when invoke
        // settles — do not rely solely on agent:log done (can be dropped/raced).
        if (res && res.ok === false) {
          terminalSyncRef.current.add(sid)
          if (!terminalLiveRef.current.has(sid)) {
            dispatch({
              type: 'message/append',
              sessionId: sid,
              message: {
                id: uuid(),
                role: 'system',
                content: res.message ?? t(localeRef.current, 'chat.failed'),
                createdAt: Date.now()
              }
            })
          }
        }
      } catch (err) {
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: {
            id: uuid(),
            role: 'system',
            content:
              err instanceof Error ? err.message : t(localeRef.current, 'chat.unknownError'),
            createdAt: Date.now()
          }
        })
      } finally {
        dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
        if (liveRunRef.current.get(sid)) {
          liveRunRef.current.delete(sid)
        }
      }
    },
    [dispatch]
  )

  const onStop = useCallback(() => {
    const cur = storeRef.current
    const sid = cur.activeSessionId
    if (!sid) return
    // Allow cancelled agent:log through even if a prior sync fail marked the session.
    terminalSyncRef.current.delete(sid)
    void window.api.agentCancel({ sessionId: sid }).then((res) => {
      const r = res as { ok?: boolean; value?: { alreadyIdle?: boolean } }
      // No live run / cancel fail → unlock now.
      // Live cancel: still force-unlock after short grace if cancelled log is lost.
      if ((r?.ok && r.value?.alreadyIdle) || r?.ok === false) {
        dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
        return
      }
      window.setTimeout(() => {
        const still = storeRef.current.sessions.find((s) => s.id === sid)?.running
        if (still) {
          dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
        }
      }, 1500)
    })
  }, [dispatch])

  const onAskUserAnswer = useCallback(
    (requestId: string, value: string | boolean | null) => {
      setAskUserPrompt((cur) => (cur?.requestId === requestId ? null : cur))
      void window.api.agentAnswer({ requestId, value })
    },
    [],
  )

  return { onSend, onStop, running, askUserPrompt, onAskUserAnswer }
}
