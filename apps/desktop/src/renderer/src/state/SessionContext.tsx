import { createContext, useContext, useReducer, useEffect, type Dispatch, type ReactNode } from 'react'
import type { SessionAction, SessionsStore, Session, Message, Artifact, ModelOverride } from '../types/session'
import { loadSessions, saveSessions, loadSettings, migratePermissionMode } from './storage'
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
  modelOverride: modelOverride ?? null,
  permissionMode: { approval: 'ask' },
  mounts: {},
  draftAttachments: [],
  messages: [],
  artifacts: []
})

const defaultState: SessionsStore = {
  version: 1,
  activeSessionId: null,
  sessions: []
}

function createInitialState(): SessionsStore {
  const loaded = loadSessions()
  if (!loaded) return defaultState
  return {
    ...loaded,
    sessions: loaded.sessions.map((s) =>
      s.permissionMode == null ? s : { ...s, permissionMode: migratePermissionMode(s.permissionMode) }
    ),
  }
}

function reducer(state: SessionsStore, action: SessionAction): SessionsStore {
  switch (action.type) {
    case 'session/create': {
      const s = makeSession(action.sessionId, action.modelOverride)
      return { ...state, activeSessionId: s.id, sessions: [s, ...state.sessions] }
    }
    case 'session/select':
      return { ...state, activeSessionId: action.sessionId }
    case 'session/open': {
      const now = Date.now()
      const idx = state.sessions.findIndex((s) => s.id === action.sessionId)
      if (idx >= 0) {
        return {
          ...state,
          activeSessionId: action.sessionId,
          sessions: state.sessions.map((s) =>
            s.id === action.sessionId
              ? {
                  ...s,
                  updatedAt: now,
                  ...(action.title !== undefined ? { title: action.title } : {}),
                  ...(action.messages !== undefined ? { messages: action.messages } : {}),
                  ...(action.artifacts !== undefined ? { artifacts: action.artifacts } : {}),
                }
              : s,
          ),
        }
      }
      const created = makeSession(action.sessionId)
      if (action.title !== undefined) created.title = action.title
      if (action.messages !== undefined) created.messages = action.messages
      if (action.artifacts !== undefined) created.artifacts = action.artifacts
      created.updatedAt = now
      return {
        ...state,
        activeSessionId: created.id,
        sessions: [created, ...state.sessions],
      }
    }
    case 'session/delete': {
      const filtered = state.sessions.filter((s) => s.id !== action.sessionId)
      let nextActive = state.activeSessionId
      if (state.activeSessionId === action.sessionId) {
        // Prefer normal tasks; never auto-activate automation history sessions
        nextActive =
          filtered.find((s) => !s.id.startsWith('auto_sess_'))?.id ?? null
      }
      return { ...state, activeSessionId: nextActive, sessions: filtered }
    }
    case 'message/append': {
      const now = Date.now()
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? { ...s, updatedAt: action.silent ? s.updatedAt : now, messages: [...s.messages, action.message] }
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
      if (action.followUps !== undefined) patch.followUps = action.followUps ?? undefined
      if (action.knowledgeBases !== undefined) patch.knowledgeBases = action.knowledgeBases ?? undefined
      if (action.kbSegments !== undefined) patch.kbSegments = action.kbSegments ?? undefined
      if (Object.keys(patch).length === 0) return state
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? {
                ...s,
                updatedAt: action.silent ? s.updatedAt : now,
                messages: s.messages.map((m) =>
                  m.id === action.messageId ? { ...m, ...patch } : m
                )
              }
            : s
        )
      }
    }
    case 'message/truncateAfter': {
      const sid = action.sessionId
      if (!sid) return state
      const now = Date.now()
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== sid) return s
          const idx = s.messages.findIndex((m) => m.id === action.id)
          if (idx < 0) return s
          return { ...s, updatedAt: now, messages: s.messages.slice(0, idx + 1) }
        })
      }
    }
    case 'artifact/append': {
      const a = action.artifact
      const { messageId: msgId, runId } = action
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== a.sessionId) return s
          // Dedupe: skip if artifact id already exists (prevents duplicate cards after replay)
          if (s.artifacts.some((x) => x.id === a.id)) return s
          const now = Date.now()
          // link artifact to message
          const targetMsgId =
            msgId ||
            (runId
              ? [...s.messages].reverse().find((m) => m.role === 'assistant' && m.runId === runId)?.id
              : undefined)
          let nextMessages = s.messages
          if (targetMsgId) {
            nextMessages = s.messages.map((m) => {
              if (m.id !== targetMsgId) return m
              const ids = m.artifactIds ?? []
              return ids.includes(a.id) ? m : { ...m, artifactIds: [...ids, a.id] }
            })
          }
          const opened = s.openedArtifactIds ?? []
          const autoOpen = Boolean(a.format) && !opened.includes(a.id)
          return {
            ...s,
            updatedAt: action.silent ? s.updatedAt : now,
            artifacts: [...s.artifacts, a],
            messages: nextMessages,
            openedArtifactIds: autoOpen ? [...opened, a.id] : opened,
            activeArtifactId: autoOpen ? a.id : s.activeArtifactId,
            activeBrowserTabId: autoOpen ? null : s.activeBrowserTabId,
          }
        })
      }
    }
    case 'artifact/update': {
      const now = Date.now()
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? {
                ...s,
                updatedAt: action.silent ? s.updatedAt : now,
                artifacts: s.artifacts.map((a) =>
                  a.id === action.artifactId
                    ? {
                        ...a,
                        ...(action.status !== undefined ? { status: action.status } : {}),
                        ...(action.title !== undefined ? { title: action.title } : {}),
                        ...(action.editable !== undefined ? { editable: action.editable } : {}),
                        ...(action.downloadable !== undefined ? { downloadable: action.downloadable } : {}),
                      }
                    : a
                ),
              }
            : s
        ),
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
          s.id === sid ? { ...s, running: action.running } : s
        )
      }
    }
    case 'ui/selectArtifact':
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          const ids = s.openedArtifactIds ?? []
          return {
            ...s,
            activeArtifactId: action.artifactId,
            activeBrowserTabId: null,
            openedArtifactIds: ids.includes(action.artifactId) ? ids : [...ids, action.artifactId],
          }
        }),
      }
    case 'ui/openBrowserTab':
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          const steal = (s.openedBrowserTabs ?? []).some((t) => t.id === action.tab.id)
          if (s.id !== action.sessionId) {
            if (!steal) return s
            const remaining = (s.openedBrowserTabs ?? []).filter((t) => t.id !== action.tab.id)
            return {
              ...s,
              openedBrowserTabs: remaining,
              activeBrowserTabId:
                s.activeBrowserTabId === action.tab.id
                  ? remaining[0]?.id ?? null
                  : s.activeBrowserTabId,
            }
          }
          const tabs = s.openedBrowserTabs ?? []
          const existingIdx = tabs.findIndex((t) => t.id === action.tab.id)
          const nextTabs =
            existingIdx >= 0
              ? tabs.map((t) =>
                  t.id === action.tab.id
                    ? {
                        ...t,
                        title: action.tab.title || t.title,
                        url: action.tab.url || t.url,
                      }
                    : t,
                )
              : [...tabs, action.tab]
          return {
            ...s,
            openedBrowserTabs: nextTabs,
            activeBrowserTabId: action.tab.id,
            activeArtifactId: null,
          }
        }),
      }
    case 'ui/selectBrowserTab':
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          const tabs = s.openedBrowserTabs ?? []
          if (!tabs.some((t) => t.id === action.tabId)) return s
          return { ...s, activeBrowserTabId: action.tabId, activeArtifactId: null }
        }),
      }
    case 'ui/closeBrowserTab':
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          const tabs = s.openedBrowserTabs ?? []
          const idx = tabs.findIndex((t) => t.id === action.tabId)
          if (idx < 0) return s
          const remaining = tabs.filter((t) => t.id !== action.tabId)
          let activeBrowserTabId = s.activeBrowserTabId
          let activeArtifactId = s.activeArtifactId
          if (s.activeBrowserTabId === action.tabId) {
            if (remaining.length > 0) {
              const neighborIdx = Math.min(idx, remaining.length - 1)
              activeBrowserTabId = remaining[neighborIdx].id
            } else if ((s.openedArtifactIds ?? []).length > 0) {
              activeBrowserTabId = null
              activeArtifactId = (s.openedArtifactIds as string[])[0]
            } else {
              activeBrowserTabId = null
              activeArtifactId = null
            }
          }
          return { ...s, openedBrowserTabs: remaining, activeBrowserTabId, activeArtifactId }
        }),
      }
    case 'ui/updateBrowserTab':
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          const tabs = s.openedBrowserTabs ?? []
          if (!tabs.some((t) => t.id === action.tabId)) return s
          return {
            ...s,
            openedBrowserTabs: tabs.map((t) =>
              t.id === action.tabId
                ? {
                    ...t,
                    ...(action.title !== undefined ? { title: action.title } : {}),
                    ...(action.url !== undefined ? { url: action.url } : {}),
                  }
                : t
            ),
          }
        }),
      }
    case 'ui/closeArtifact': {
      // 关闭 tab：从 openedArtifactIds 移除；若是当前激活项则退回工作流 tab
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          const ids = s.openedArtifactIds ?? []
          if (!action.artifactId) {
            // legacy：无 artifactId → 仅清激活
            return { ...s, activeArtifactId: null }
          }
          const next = ids.filter((id) => id !== action.artifactId)
          // 关闭激活 tab → 切到剩余第一个；一个不剩 → 浏览器芯片，否则 Empty（面板由 AppShell openedMap 决定显隐）
          let active =
            s.activeArtifactId === action.artifactId
              ? next.length > 0
                ? next[0]
                : null
              : s.activeArtifactId
          let activeBrowserTabId = s.activeBrowserTabId
          if (s.activeArtifactId === action.artifactId && next.length === 0 && !activeBrowserTabId) {
            const bt = s.openedBrowserTabs ?? []
            if (bt.length > 0) activeBrowserTabId = bt[bt.length - 1]!.id
          }
          return { ...s, openedArtifactIds: next, activeArtifactId: active, activeBrowserTabId }
        }),
      }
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
    case 'session/setModelOverride':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, modelOverride: action.modelOverride } : s
        )
      }
    case 'session/setPermissionMode':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, permissionMode: action.permissionMode } : s
        )
      }
    case 'session/setMounts':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? { ...s, mounts: { ...(s.mounts ?? {}), ...action.mounts } }
            : s
        )
      }
    case 'session/setDraftAttachments':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, draftAttachments: action.draftAttachments } : s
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
  const [store, rawDispatch] = useReducer(reducer, null, createInitialState)

  const dispatch: Dispatch<SessionAction> = (action) => {
    if (action.type === 'session/delete') {
      const sess = store.sessions.find((s) => s.id === action.sessionId)
      for (const tab of sess?.openedBrowserTabs ?? []) {
        void window.api.browser.close({ tabId: tab.id })
      }
    }
    rawDispatch(action)
  }

  // Debounce persist — stream tokens would otherwise JSON.stringify+localStorage every delta (jank).
  useEffect(() => {
    const id = window.setTimeout(() => saveSessions(store), 400)
    return () => window.clearTimeout(id)
  }, [store])

  return <SessionContext.Provider value={{ store, dispatch }}>{children}</SessionContext.Provider>
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within SessionProvider')
  return ctx
}
