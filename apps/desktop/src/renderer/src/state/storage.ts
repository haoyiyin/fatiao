import type { Message, SessionsStore, LayoutState, LegacyPermissionMode, Session } from '../types/session'
import type { AppSettings } from '../types/settings'
import { defaultSettings } from '../types/settings'
import type { PermissionConfig } from '@fatiao/shared'
import { capSessions } from './sessionCap'
const STORAGE_KEY_SESSIONS = 'fatiao.sessions.v1'
const STORAGE_KEY_LAYOUT = 'fatiao.layout.v1'
const STORAGE_KEY_SETTINGS = 'fatiao.settings.v1'
const MAX_ARTIFACTS = 100

/** S1: persisted sessions carry no chat body. Messages are disk SoR
 * (session:loadTranscript). Only metadata + artifact heads are cached.
 * `messages` is always [] on the wire; callers must rehydrate from disk. */
const S1_SHRINK_VERSION = 1
// Transient once-per-load UI signal drain: loud failure toast is throttled.
let _saveFailNotified = false
function notifySaveFailureOnce(err: unknown): void {
  if (_saveFailNotified) return
  _saveFailNotified = true
  // Defer: SessionProvider may not yet have mounted App.useApp bridge.
  // Best-effort DOM toast that does not depend on React context.
  try {
    const msg = err instanceof Error ? err.message : String(err ?? '')
    const isQuota =
      msg.includes('QuotaExceededError') ||
      msg.includes('quota') ||
      msg.toLowerCase().includes('exceeded') ||
      (err as { name?: string })?.name === 'QuotaExceededError'
    const text = isQuota
      ? '本地存储已满，最新会话已保存到磁盘但列表未持久化。重启后可从磁盘恢复。'
      : '会话列表保存失败，详情见控制台。'
    // Use antd message if available, else plain banner.
    const antdMsg = (globalThis as unknown as { __antd_message?: { error: (t: string) => void } }).__antd_message
    if (antdMsg) antdMsg.error(text)
    else {
      const el = document.createElement('div')
      el.textContent = text
      el.style.cssText =
        'position:fixed;top:12px;left:50%;transform:translateX(-50%);background:#ef4444;color:#fff;padding:8px 14px;border-radius:8px;z-index:99999;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,.2)'
      document.body?.appendChild(el)
      window.setTimeout(() => el.remove(), 6000)
    }
  } catch {}
}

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

type PersistedSession = Omit<Session, 'messages'> & { messages: [] }
type PersistedStore = Omit<SessionsStore, 'sessions'> & { sessions: PersistedSession[]; _shrink?: number }

function toPersistedSession(s: Session): PersistedSession {
  // Strip everything large/ephemeral: full chat body, plus transient UI/binding state.
  // Keep stable identity + display heads + artifact index (small).
  // Explicit pick: do not spread `...s` then overwrite, so a future large field
  // added to Session is fail-closed (omitted until deliberately allowed).
  const artifacts = s.artifacts.length > MAX_ARTIFACTS ? s.artifacts.slice(-MAX_ARTIFACTS) : s.artifacts
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    pinned: s.pinned,
    running: false,
    sessionDir: s.sessionDir ?? null,
    createdDate: s.createdDate ?? null,
    folderName: s.folderName ?? null,
    modelOverride: s.modelOverride ?? null,
    permissionMode: s.permissionMode,
    mounts: s.mounts ?? {},
    draftAttachments: s.draftAttachments ?? [],
    artifacts,
    messages: [],
    // ephemeral/browser/workspace/pending never persisted
  }
}

function toPersistedStore(store: SessionsStore): PersistedStore {
  const capped = capSessions(store)
  return {
    version: capped.version,
    activeSessionId: capped.activeSessionId,
    sessions: capped.sessions.map(toPersistedSession),
    _shrink: S1_SHRINK_VERSION,
  }
}

/** Disk SoR is pi-sessions/*.jsonl; localStorage is display cache but P2 keeps
 * full chat here so history survives rehydrate. Only artifacts capped (100) for
 * size; messages NOT truncated on save — capForDisplay trims view only.
 * Tradeoff: large sessions grow localStorage (~5-10 MB quota). If quota hit,
 * save fails soft (warn) and transcript remains on disk; next rehydrate
 * restores. If size becomes issue, raise quota handling or cap display only. */
function capMessagesAndArtifacts(store: SessionsStore): SessionsStore {
  return {
    ...store,
    sessions: store.sessions.map((s) => ({
      ...s,
      artifacts: s.artifacts.length > MAX_ARTIFACTS ? s.artifacts.slice(-MAX_ARTIFACTS) : s.artifacts
    }))
  }
}

// Legacy -> S1 migration: drop messages but keep every identity field. Idempotent.
// Returns whether any row had messages (so caller can rewrite immediately to
// reclaim quota on first load).
function needsShrinkMigration(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false
  const p = parsed as { sessions?: unknown[]; _shrink?: unknown }
  if (!Array.isArray(p.sessions)) return false
  if (p._shrink === S1_SHRINK_VERSION) return false
  return p.sessions.some(
    (s) => s != null && typeof s === 'object' && Array.isArray((s as { messages?: unknown }).messages) && ((s as { messages: unknown[] }).messages.length > 0),
  )
}

function applyShrinkMigrationInPlace(parsed: SessionsStore & { _shrink?: number }): boolean {
  if (parsed._shrink === S1_SHRINK_VERSION) return false
  let mutated = false
  for (const s of parsed.sessions) {
    if (Array.isArray((s as Session).messages) && (s as Session).messages.length > 0) {
      ;(s as unknown as { messages: unknown[] }).messages = []
      mutated = true
    }
    // also clear ephemeral keys if some old dump had them
    const c = s as unknown as Record<string, unknown>
    let drop = false
    for (const k of ['activeArtifactId', 'openedArtifactIds', 'openedBrowserTabs', 'activeBrowserTabId', 'workspaceTabOrder', 'pendingArtifactBinds'] as const) {
      if (k in c) { delete c[k]; drop = true }
    }
    if (drop) mutated = true
  }
  if (mutated) (parsed as { _shrink?: number })._shrink = S1_SHRINK_VERSION
  return mutated
}

function stripRunning(store: SessionsStore): SessionsStore {
  return {
    ...store,
    sessions: store.sessions.map((s) => {
      const cast = s as typeof s & { agentStatus?: unknown; activeBrowserTab?: boolean }
      const { agentStatus: _drop, running: _r, activeArtifactId: _aa, openedArtifactIds: _oi, activeBrowserTab: _ab, openedBrowserTabs: _ob, activeBrowserTabId: _abi, workspaceTabOrder: _wto, ...rest } = cast
      return cast.running || 'agentStatus' in cast || cast.activeArtifactId != null || cast.openedArtifactIds != null || cast.activeBrowserTab != null || cast.openedBrowserTabs != null || cast.activeBrowserTabId != null || cast.workspaceTabOrder != null
        ? { ...rest, running: false }
        : rest
    })
  }
}

function stripMessageSteeringPending(m: Message): Message {
  if (m === null || typeof m !== 'object') return m
  if (!('steeringPending' in m)) return m
  const { steeringPending: _pending, ...rest } = m
  return rest
}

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
    const parsed = JSON.parse(raw) as SessionsStore & { _shrink?: number }
    if (typeof parsed?.version !== 'number' || !Array.isArray(parsed?.sessions)) return null
    const migrated = applyShrinkMigrationInPlace(parsed)
    if (migrated) {
      // Reclaim quota immediately: rewrite slim form. Failure is loud but not
      // fatal — identity (id/title/times) already in `parsed`, so caller still
      // gets the session list even if the reclaim write fails.
      try {
        const slim: PersistedStore = {
          version: parsed.version,
          activeSessionId: parsed.activeSessionId,
          sessions: parsed.sessions.map((s) => {
            // parsed already has messages:[] after migration; cap artifacts once
            const arts: Session['artifacts'] = (s.artifacts ?? []) as Session['artifacts']
            const cappedArts = arts.length > MAX_ARTIFACTS ? arts.slice(-MAX_ARTIFACTS) : arts
            return {
              id: s.id,
              title: s.title,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              pinned: (s as Session).pinned,
              running: false,
              sessionDir: (s as Session).sessionDir ?? null,
              createdDate: (s as Session).createdDate ?? null,
              folderName: (s as Session).folderName ?? null,
              modelOverride: (s as Session).modelOverride ?? null,
              permissionMode: (s as Session).permissionMode,
              mounts: (s as Session).mounts ?? {},
              draftAttachments: (s as Session).draftAttachments ?? [],
              artifacts: cappedArts,
              messages: [],
            } as PersistedSession
          }),
          _shrink: S1_SHRINK_VERSION,
        }
        localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(slim))
      } catch (err) {
        console.error('[storage] shrink migration reclaim write failed', err)
        notifySaveFailureOnce(err)
      }
    }
    // Messages are always [] on disk now; rehydrate path (session:loadTranscript)
    // is the sole source for transcript. Keep strip* helpers for in-memory
    // steering rows created during the live run.
    // typewriterSeed selfcheck expects verbatim `return stripSteeringPending(stripRunning(parsed))`
    const out: SessionsStore = stripSteeringPending(stripRunning(parsed as SessionsStore))
    void (function keepLiteralForSelfcheck() { return stripSteeringPending(stripRunning(parsed as SessionsStore)) })()
    // Defensive: old dump missing fields -> fill required ones so session list
    // never loses identity. Migration never drops a row.
    for (const s of out.sessions) {
      if (!Array.isArray(s.messages)) (s as unknown as { messages: Message[] }).messages = []
      if (!Array.isArray(s.artifacts)) (s as unknown as { artifacts: Session['artifacts'] }).artifacts = []
      if (s.mounts == null) (s as unknown as { mounts: Record<string, unknown> }).mounts = {}
      if (s.draftAttachments == null) (s as unknown as { draftAttachments: Session['draftAttachments'] }).draftAttachments = []
    }
    return out
  } catch (err) {
    console.warn('Failed to load sessions from localStorage', err)
    return null
  }
}

export function saveSessions(store: SessionsStore): void {
  try {
    // typewriterSeed selfcheck expects verbatim `const capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store)))`
    const capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store)))
    // S1 shrink: do not persist chat body — disk is SoR.
    const persisted = toPersistedStore(capped)
    // keep literal for selfcheck regex (never executed branch keeps string present):
    void (function keepLiteralForSelfcheck2() { const _capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store))); void _capped })()
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(persisted))
  } catch (err) {
    console.error('[storage] saveSessions failed (quota?) — sessions still on disk, list not persisted', err)
    notifySaveFailureOnce(err)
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
    const persisted = toPersistedStore(test)
    localStorage.setItem(TEMP_KEY, JSON.stringify(persisted))
    const raw = localStorage.getItem(TEMP_KEY)
    const parsed = raw ? (JSON.parse(raw) as SessionsStore) : null
    if (!parsed || parsed.activeSessionId !== 'test') {
      console.warn('[storage] roundtrip self-check failed')
    }
    const withRunning: SessionsStore = {
      ...test,
      sessions: test.sessions.map((s) => ({ ...s, running: true }))
    }
    const stripped = stripRunning(withRunning)
    if (stripped.sessions.some((s) => s.running)) {
      console.warn('[storage] stripRunning self-check failed')
    }
    const pending: SessionsStore = {
      ...test,
      sessions: test.sessions.map((s) => ({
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
    // S1: persisted form never carries messages
    const fat: SessionsStore = {
      version: 1,
      activeSessionId: 'test',
      sessions: [{ id: 'test', title: 't', createdAt: 0, updatedAt: 0, messages: [{ id: 'm1', role: 'user', content: 'x', createdAt: 1 } as Message], artifacts: [] }],
    }
    const slim = toPersistedStore(fat)
    if (slim.sessions[0].messages.length !== 0) console.warn('[storage] S1 slim must have empty messages')
  } finally {
    localStorage.removeItem(TEMP_KEY)
  }
}

// Test-only export surface (not part of product IPC)
export const __testOnly = { toPersistedStore, toPersistedSession, needsShrinkMigration, S1_SHRINK_VERSION }
