import type { SessionsStore, LayoutState } from '../types/session'
import type { AppSettings } from '../types/settings'
import { defaultSettings } from '../types/settings'
import type { AutomationsStore } from '../types/automation'
import { defaultAutomationsStore } from '../types/automation'

const STORAGE_KEY_SESSIONS = 'fatiao.sessions.v1'
const STORAGE_KEY_LAYOUT = 'fatiao.layout.v1'
const STORAGE_KEY_SETTINGS = 'fatiao.settings.v1'
const AUTOMATIONS_KEY = 'fatiao.automations.v1'
export const MAX_AUTOMATIONS = 50

const MAX_SESSIONS = 50
const MAX_MESSAGES = 200
const MAX_ARTIFACTS = 100

function capSessions(store: SessionsStore): SessionsStore {
  if (store.sessions.length <= MAX_SESSIONS) return store
  const sorted = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt)
  const kept = sorted.slice(0, MAX_SESSIONS)
  const keptIds = new Set(kept.map((s) => s.id))
  const dropped = sorted.slice(MAX_SESSIONS)
  // Fire-and-forget delete session dirs for capped sessions
  for (const s of dropped) {
    if (s.sessionDir) {
      void window.api.sessionDeleteDir({ sessionId: s.id }).catch(() => {})
    }
  }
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
      // NOTE: content lives main-side; index trimming never deletes main files
    }))
  }
}

function stripRunning(store: SessionsStore): SessionsStore {
  return {
    ...store,
    sessions: store.sessions.map((s) => {
      // Drop ephemeral runtime fields; also strip legacy agentStatus if present.
      const { agentStatus: _drop, running: _r, activeArtifactId: _aa, openedArtifactIds: _oi, ...rest } = s as typeof s & { agentStatus?: unknown }
      return s.running || 'agentStatus' in s || s.activeArtifactId != null || s.openedArtifactIds != null
        ? { ...rest, running: false }
        : rest
    })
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

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SETTINGS)
    if (!raw) return { ...defaultSettings }
    const parsed = JSON.parse(raw)
    if (parsed?.version !== 1) return { ...defaultSettings }
    let lastChatModel: AppSettings['lastChatModel'] = null
    if (
      parsed.lastChatModel &&
      typeof parsed.lastChatModel === 'object' &&
      typeof parsed.lastChatModel.providerId === 'string' &&
      typeof parsed.lastChatModel.modelId === 'string' &&
      parsed.lastChatModel.providerId &&
      parsed.lastChatModel.modelId
    ) {
      lastChatModel = {
        providerId: parsed.lastChatModel.providerId,
        modelId: parsed.lastChatModel.modelId,
      }
    }
    let lastPermissionMode: AppSettings['lastPermissionMode'] = null
    if (parsed.lastPermissionMode === 'default' || parsed.lastPermissionMode === 'full') {
      lastPermissionMode = parsed.lastPermissionMode
    }
    return {
      version: 1,
      theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : defaultSettings.theme,
      locale: parsed.locale === 'zh' || parsed.locale === 'en' ? parsed.locale : defaultSettings.locale,
      agentSandbox: typeof parsed.agentSandbox === 'boolean' ? parsed.agentSandbox : false,
      agentMemory: typeof parsed.agentMemory === 'boolean' ? parsed.agentMemory : true,
      workflowRunMode: parsed.workflowRunMode === 'dry' || parsed.workflowRunMode === 'real' ? parsed.workflowRunMode : 'dry',
      lastChatModel,
      lastPermissionMode,
    }
  } catch {
    return { ...defaultSettings }
  }
}

export function saveSettings(s: AppSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(s))
  } catch (err) {
    console.warn('Failed to save settings to localStorage', err)
  }
}

export function loadAutomations(): AutomationsStore {
  try {
    const raw = localStorage.getItem(AUTOMATIONS_KEY)
    if (!raw) return { ...defaultAutomationsStore }
    const parsed = JSON.parse(raw) as AutomationsStore
    if (parsed?.version !== 1 || !Array.isArray(parsed?.items)) return { ...defaultAutomationsStore }
    return {
      version: 1,
      items: parsed.items.slice(0, MAX_AUTOMATIONS)
    }
  } catch (err) {
    console.warn('Failed to load automations from localStorage', err)
    return { ...defaultAutomationsStore }
  }
}

export function saveAutomations(store: AutomationsStore): void {
  try {
    const capped: AutomationsStore = {
      ...store,
      items: store.items.slice(-MAX_AUTOMATIONS)
    }
    localStorage.setItem(AUTOMATIONS_KEY, JSON.stringify(capped))
  } catch (err) {
    console.warn('Failed to save automations to localStorage', err)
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
