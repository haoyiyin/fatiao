import type { Message, SessionsStore, LayoutState, LegacyPermissionMode } from '../types/session'
import type { AppSettings } from '../types/settings'
import { defaultSettings } from '../types/settings'
import type { PermissionConfig } from '@fatiao/shared'
const STORAGE_KEY_SESSIONS = 'fatiao.sessions.v1'
const STORAGE_KEY_LAYOUT = 'fatiao.layout.v1'
const STORAGE_KEY_SETTINGS = 'fatiao.settings.v1'
const MAX_SESSIONS = 50
const MAX_MESSAGES = 200
const MAX_ARTIFACTS = 100

/**
 * Lazy read-time migration: legacy per-session permission strings ('default' | 'full')
 * → canonical PermissionConfig. No disk rewrite (plan: lazy on read only).
 * ponytail: not yet wired into loadSessions — Session.permissionMode is still typed
 * LegacyPermissionMode and the run path (useAgentBridge → agentRun) still consumes the
 * string. Wire here when the run path accepts PermissionConfig.
 */
export function migratePermissionMode(
  pm: LegacyPermissionMode | PermissionConfig | undefined | null,
): PermissionConfig | undefined {
  if (pm == null) return undefined
  if (typeof pm === 'string') {
    return pm === 'full' ? { approval: 'never' } : { approval: 'ask' }
  }
  const legacy = pm as PermissionConfig & { sandbox?: unknown }
  if ('sandbox' in legacy) {
    return { approval: legacy.approval }
  }
  return pm
}

function capSessions(store: SessionsStore): SessionsStore {
  // Automation history sessions must not compete with user tasks for the cap
  // (and must not cause sessionDeleteDir of real chats).
  const autos = store.sessions.filter((s) => s.id.startsWith('auto_sess_'))
  const normals = store.sessions.filter((s) => !s.id.startsWith('auto_sess_'))
  if (normals.length <= MAX_SESSIONS) return store
  const sorted = [...normals].sort((a, b) => b.updatedAt - a.updatedAt)
  const keptNormals = sorted.slice(0, MAX_SESSIONS)
  const keptIds = new Set([...keptNormals, ...autos].map((s) => s.id))
  const dropped = sorted.slice(MAX_SESSIONS)
  // Fire-and-forget delete session dirs for capped user sessions only
  for (const s of dropped) {
    if (s.sessionDir) {
      void window.api.sessionDeleteDir({ sessionId: s.id }).catch(() => {})
    }
  }
  return {
    ...store,
    sessions: [...keptNormals, ...autos],
    activeSessionId:
      store.activeSessionId && keptIds.has(store.activeSessionId)
        ? store.activeSessionId
        : keptNormals[0]?.id ?? null,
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
      const cast = s as typeof s & { agentStatus?: unknown; activeBrowserTab?: boolean }
      const { agentStatus: _drop, running: _r, activeArtifactId: _aa, openedArtifactIds: _oi, activeBrowserTab: _ab, openedBrowserTabs: _ob, activeBrowserTabId: _abi, workspaceTabOrder: _wto, ...rest } = cast
      return cast.running || 'agentStatus' in cast || cast.activeArtifactId != null || cast.openedArtifactIds != null || cast.activeBrowserTab != null || cast.openedBrowserTabs != null || cast.activeBrowserTabId != null || cast.workspaceTabOrder != null
        ? { ...rest, running: false }
        : rest
    })
  }
}

/** Drop ONLY the ephemeral `steeringPending` marker from one message.
 * Immutable: the key is removed by destructuring, so `content`, `steering`,
 * `id`, `createdAt` and every other field survive byte-for-byte and the row is
 * never deleted. A row without the key is returned by identity (no copy), so
 * ordinary messages are provably untouched.
 * The key is stripped whenever present — whatever its value — because every
 * reader tests `=== true`, so a stale `true` left in storage is the only value
 * that can hijack a later same-text `user_message` after a reload.
 * Tolerates old/malformed JSON rows (null / non-object) instead of throwing.
 *
 * (Body is deliberately free of TypeScript syntax so the selfcheck can slice
 * this block verbatim and run it as plain JS against the shipped source.)
 */
function stripMessageSteeringPending(m: Message): Message {
  if (m === null || typeof m !== 'object') return m
  if (!('steeringPending' in m)) return m
  const { steeringPending: _pending, ...rest } = m
  return rest
}

/** Strip the ephemeral marker across every session of a store. Sessions with no
 * marked message keep their identity; `messages` array identity is preserved
 * unless a strip actually happened. Robust against old JSON shapes.
 *
 * (Body deliberately free of TypeScript syntax — see above.)
 */
function stripSteeringPending(store: SessionsStore): SessionsStore {
  if (store === null || typeof store !== 'object' || !Array.isArray(store.sessions)) return store
  let changed = false
  const sessions = store.sessions.map((s) => {
    if (s === null || typeof s !== 'object' || !Array.isArray(s.messages)) return s
    const dirty = s.messages.some(
      (m) => m !== null && typeof m === 'object' && 'steeringPending' in m,
    )
    if (!dirty) return s
    changed = true
    return { ...s, messages: s.messages.map(stripMessageSteeringPending) }
  })
  return changed ? { ...store, sessions } : store
}

export function loadSessions(): SessionsStore | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SESSIONS)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SessionsStore
    if (typeof parsed?.version !== 'number' || !Array.isArray(parsed?.sessions)) return null
    return stripSteeringPending(stripRunning(parsed))
  } catch (err) {
    console.warn('Failed to load sessions from localStorage', err)
    return null
  }
}

export function saveSessions(store: SessionsStore): void {
  try {
    const capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store)))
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

function isSavedLocale(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 2 &&
    value.length <= 16 &&
    /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(value)
  )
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
      theme: parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system' ? parsed.theme : defaultSettings.theme,
      locale: isSavedLocale(parsed.locale) ? parsed.locale : defaultSettings.locale,
      agentSandbox: typeof parsed.agentSandbox === 'boolean' ? parsed.agentSandbox : false,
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

// DEV self-check — never touches production storage keys
if (import.meta.env?.DEV) {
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
    // Marker never survives a save/load roundtrip; row + text are preserved.
    const pending: SessionsStore = {
      ...capped,
      sessions: capped.sessions.map((s) => ({
        ...s,
        messages: [
          ...s.messages,
          { id: 'pend', role: 'user' as const, content: 'Ship it', createdAt: 1, steering: true, steeringPending: true },
        ],
      })),
    }
    const cleaned = stripSteeringPending(pending)
    const row = cleaned.sessions[0].messages[cleaned.sessions[0].messages.length - 1]
    if (
      'steeringPending' in row ||
      row.content !== 'Ship it' ||
      row.steering !== true ||
      row.id !== 'pend'
    ) {
      console.warn('[storage] stripSteeringPending self-check failed')
    }
  } finally {
    localStorage.removeItem(TEMP_KEY)
  }
}
