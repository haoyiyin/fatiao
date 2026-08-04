import { createContext, useContext, useReducer, useEffect, type Dispatch, type ReactNode } from 'react'
import type { SessionAction, SessionsStore, Session, Message, Artifact, ModelOverride } from '../types/session'
import { loadSessions, saveSessions, loadSettings } from './storage'
import { t } from '../i18n/i18n'

const uuid = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random()}`
}

const makeSession = (id?: string, modelOverride?: ModelOverride | null): Session => ({
  id: id ?? uuid(),
  title: t(loadSettings().locale, 'task.defaultTitle'),
  createdAt: Date.now(),
  updatedAt: Date.now(),
  workflowId: null,
  modelOverride: modelOverride ?? null,
  messages: [],
  artifacts: []
})

const defaultState: SessionsStore = {
  version: 1,
  activeSessionId: null,
  sessions: []
}

function createInitialState(): SessionsStore {
  return loadSessions() ?? defaultState
}

function reducer(state: SessionsStore, action: SessionAction): SessionsStore {
  switch (action.type) {
    case 'session/create': {
      const s = makeSession(action.sessionId, action.modelOverride)
      return { ...state, activeSessionId: s.id, sessions: [s, ...state.sessions] }
    }
    case 'session/select':
      return { ...state, activeSessionId: action.sessionId }
    case 'session/delete': {
      const filtered = state.sessions.filter((s) => s.id !== action.sessionId)
      let nextActive = state.activeSessionId
      if (state.activeSessionId === action.sessionId) {
        nextActive = filtered.length > 0 ? filtered[0].id : null
      }
      return { ...state, activeSessionId: nextActive, sessions: filtered }
    }
    case 'message/append': {
      const now = Date.now()
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? { ...s, updatedAt: now, messages: [...s.messages, action.message] }
            : s
        )
      }
    }
    case 'message/update': {
      const now = Date.now()
      const patch: Partial<Message> = {}
      if (action.content !== undefined) patch.content = action.content
      if (action.thinking !== undefined) patch.thinking = action.thinking
      if (action.thinkingCollapsed !== undefined) patch.thinkingCollapsed = action.thinkingCollapsed
      if (action.durationMs !== undefined) patch.durationMs = action.durationMs
      if (action.runId !== undefined) patch.runId = action.runId
      if (Object.keys(patch).length === 0) return state
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? {
                ...s,
                updatedAt: now,
                messages: s.messages.map((m) =>
                  m.id === action.messageId ? { ...m, ...patch } : m
                )
              }
            : s
        )
      }
    }
    case 'artifact/append': {
      const now = Date.now()
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.artifact.sessionId
            ? { ...s, updatedAt: now, artifacts: [...s.artifacts, action.artifact] }
            : s
        )
      }
    }
    case 'artifact/clear':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? { ...s, updatedAt: Date.now(), artifacts: [] }
            : s
        )
      }
    case 'agent/setRunning': {
      const sid = action.sessionId ?? state.activeSessionId
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === sid
            ? { ...s, running: action.running, ...(action.running ? {} : { agentStatus: null }) }
            : s
        )
      }
    }
    case 'agent/setStatus':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, agentStatus: action.status } : s
        )
      }
    case 'session/clearActive':
      return { ...state, activeSessionId: null }
    case 'session/rename':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, title: action.title } : s
        )
      }
    case 'session/setWorkflowId':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, workflowId: action.workflowId } : s
        )
      }
    case 'session/setModelOverride':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, modelOverride: action.modelOverride } : s
        )
      }
    case 'session/setDir':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? { ...s, sessionDir: action.sessionDir, createdDate: action.createdDate, folderName: action.folderName }
            : s
        )
      }
    case 'hydrate':
      return { ...action.store }
    default:
      return state
  }
}

interface SessionContextValue {
  store: SessionsStore
  dispatch: Dispatch<SessionAction>
}

const SessionContext = createContext<SessionContextValue | null>(null)

export function SessionProvider({ children }: { children: ReactNode }): JSX.Element {
  const [store, dispatch] = useReducer(reducer, null, createInitialState)

  useEffect(() => {
    saveSessions(store)
  }, [store])

  return <SessionContext.Provider value={{ store, dispatch }}>{children}</SessionContext.Provider>
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within SessionProvider')
  return ctx
}
