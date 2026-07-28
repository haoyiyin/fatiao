import { useCallback, useEffect, useRef } from 'react'
import { useSession } from '../state/SessionContext'
import type { AgentStepResult } from '../../../main/agent/types'

const uuid = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random()}`
}

export function useAgentBridge() {
  const { store, dispatch } = useSession()
  const storeRef = useRef(store)
  storeRef.current = store

  const runSessionRef = useRef<string | null>(null)
  const unsubRef = useRef<(() => void) | null>(null)

  const running = store.sessions.find((s) => s.id === store.activeSessionId)?.running ?? false

  // Subscribe onAgentLog once on mount
  useEffect(() => {
    if (unsubRef.current) return // StrictMode double-mount guard
    unsubRef.current = window.api.onAgentLog((payload) => {
      const step = payload as AgentStepResult
      const sid = runSessionRef.current
      if (!sid) return

      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: 'tool-call',
          content: `调用工具: ${step.call.name}`,
          toolName: step.call.name,
          toolArgs: step.call.args,
          createdAt: Date.now()
        }
      })
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: 'tool-result',
          content: step.ok
            ? (typeof step.value === 'string' ? step.value : JSON.stringify(step.value))
            : (step.message ?? '失败'),
          toolOk: step.ok,
          toolValue: step.value,
          createdAt: Date.now()
        }
      })

      // Artifact for output panel
      const valStr =
        step.value != null
          ? typeof step.value === 'string'
            ? step.value
            : JSON.stringify(step.value)
          : (step.message ?? '')
      const summary = valStr.length > 80 ? valStr.slice(0, 80) + '…' : valStr
      const looksLikePath =
        typeof step.value === 'string' &&
        (/\.(bmp|png|jpg|txt)$/i.test(step.value) ||
          step.value.includes('素材库') ||
          step.call.name.includes('Generate'))
      dispatch({
        type: 'artifact/append',
        artifact: {
          id: uuid(),
          sessionId: sid,
          createdAt: Date.now(),
          kind: looksLikePath ? 'path' : 'tool-result',
          title: step.call.name,
          ok: step.ok,
          summary,
          detail: step.value,
          ...(looksLikePath && typeof step.value === 'string' ? { path: step.value } : {})
        }
      })
    })
    return () => {
      unsubRef.current?.()
      unsubRef.current = null
    }
  }, [dispatch])

  const onSend = useCallback(async (text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return

    const cur = storeRef.current
    let sid = cur.activeSessionId
    if (!sid) {
      sid = uuid()
      dispatch({ type: 'session/create', sessionId: sid })
    }

    const session = cur.sessions.find((s) => s.id === sid)
    if (session && session.title === '新会话') {
      dispatch({ type: 'session/rename', sessionId: sid, title: trimmed.slice(0, 24) })
    }

    dispatch({
      type: 'message/append',
      sessionId: sid,
      message: { id: uuid(), role: 'user', content: trimmed, createdAt: Date.now() }
    })

    dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
    runSessionRef.current = sid

    dispatch({
      type: 'message/append',
      sessionId: sid,
      message: { id: uuid(), role: 'assistant', content: '开始执行…', createdAt: Date.now() }
    })

    try {
      const result = await window.api.agentRun({ goal: trimmed })
      const r = result as { ok: boolean; value?: unknown; message?: string }
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: r.ok ? 'assistant' : 'system',
          content: r.ok ? '执行完成' : (r.message ?? '执行失败'),
          createdAt: Date.now()
        }
      })
    } catch (err) {
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: 'system',
          content: err instanceof Error ? err.message : '未知错误',
          createdAt: Date.now()
        }
      })
    } finally {
      dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
      runSessionRef.current = null
    }
  }, [dispatch])

  const onStop = useCallback(() => {
    const sid = runSessionRef.current
    window.api.agentCancel()
    if (sid) {
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: { id: uuid(), role: 'system', content: '已停止', createdAt: Date.now() }
      })
      dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
      runSessionRef.current = null
    }
  }, [dispatch])

  return { onSend, onStop, running }
}
