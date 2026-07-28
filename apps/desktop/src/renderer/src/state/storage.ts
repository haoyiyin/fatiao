import type { SessionsStore, LayoutState } from '../types/session'

const STORAGE_KEY_SESSIONS = 'fatiao.sessions.v1'
const STORAGE_KEY_LAYOUT = 'fatiao.layout.v1'

const MAX_SESSIONS = 50
const MAX_MESSAGES = 200
const MAX_ARTIFACTS = 100

function capSessions(store: SessionsStore): SessionsStore {
  if (store.sessions.length <= MAX_SESSIONS) return store
  const sorted = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt)
  const kept = sorted.slice(0, MAX_SESSIONS)
  const keptIds = new Set(kept.map((s) => s.id))
  return {
    ...store,
    sessions: kept,
    activeSessionId: store.activeSessionId && keptIds.has(store.activeSessionId) ? store.activeSessionId : kept[0]?.id ?? null
  }
}

function capMessagesAndArtifacts(store: SessionsStore): SessionsStore {
  return {
    ...store,
    sessions: store.sessions.map((s) => ({
      ...s,
      messages: s.messages.length > MAX_MESSAGES ? s.messages.slice(-MAX_MESSAGES) : s.messages,
      artifacts: s.artifacts.length > MAX_ARTIFACTS ? s.artifacts.slice(-MAX_ARTIFACTS) : s.artifacts
    }))
  }
}

function stripRunning(store: SessionsStore): SessionsStore {
  return {
    ...store,
    sessions: store.sessions.map((s) => (s.running ? { ...s, running: false } : s))
  }
}

export function loadSessions(): SessionsStore | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SESSIONS)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SessionsStore
    if (typeof parsed?.version !== 'number' || !Array.isArray(parsed?.sessions)) return null
    return stripRunning(parsed)
  } catch (err) {
    console.warn('Failed to load sessions from localStorage', err)
    return null
  }
}

export function saveSessions(store: SessionsStore): void {
  try {
    const capped = capMessagesAndArtifacts(capSessions(store))
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(capped))
  } catch (err) {
    console.warn('Failed to save sessions to localStorage', err)
  }
}

export function loadLayout(): LayoutState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_LAYOUT)
    if (!raw) return null
    const parsed = JSON.parse(raw) as LayoutState
    if (typeof parsed?.siderCollapsed !== 'boolean') return null
    return parsed
  } catch (err) {
    console.warn('Failed to load layout from localStorage', err)
    return null
  }
}

export function saveLayout(layout: LayoutState): void {
  try {
    localStorage.setItem(STORAGE_KEY_LAYOUT, JSON.stringify(layout))
  } catch (err) {
    console.warn('Failed to save layout to localStorage', err)
  }
}

// DEV self-check — never touches production storage keys
if (import.meta.env.DEV) {
  const test: SessionsStore = {
    version: 1,
    activeSessionId: 'test',
    sessions: [{ id: 'test', title: 't', createdAt: 0, updatedAt: 0, messages: [], artifacts: [] }]
  }
  const TEMP_KEY = 'fatiao.sessions.devcheck'
  try {
    const capped = capMessagesAndArtifacts(capSessions(test))
    localStorage.setItem(TEMP_KEY, JSON.stringify(capped))
    const raw = localStorage.getItem(TEMP_KEY)
    const parsed = raw ? (JSON.parse(raw) as SessionsStore) : null
    if (!parsed || parsed.activeSessionId !== 'test') {
      console.warn('[storage] roundtrip self-check failed')
    }
    const withRunning: SessionsStore = {
      ...capped,
      sessions: capped.sessions.map((s) => ({ ...s, running: true }))
    }
    const stripped = stripRunning(withRunning)
    if (stripped.sessions.some((s) => s.running)) {
      console.warn('[storage] stripRunning self-check failed')
    }
  } finally {
    localStorage.removeItem(TEMP_KEY)
  }
}
