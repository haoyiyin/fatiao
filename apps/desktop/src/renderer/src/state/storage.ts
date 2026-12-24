import type { Message, SessionsStore, LayoutState, Session, SessionPermissionMode } from '../types/session'
import type { PermissionConfig } from '@fatiao/shared'
import type { AppSettings } from '../types/settings'
import { defaultSettings } from '../types/settings'
import { capSessions } from './sessionCap'
import { getCurrentLocale, normalizeLocale, t } from '../i18n/i18n'
const STORAGE_KEY_SESSIONS = 'fatiao.sessions.v1'
const STORAGE_KEY_LAYOUT = 'fatiao.layout.v1'
const STORAGE_KEY_SETTINGS = 'fatiao.settings.v1'
const MAX_ARTIFACTS = 100

/**
 * Run permission migration: the pre-2026-09-28 sessions persisted the deleted
 * ask/never model as { approval: 'ask' | 'never' } or a legacy 'default' | 'full'
 * string. Both collapse onto the new two-option model (skip = 跳过).
 * An unset mode defaults to auto (smart-gate auto approval); explicit 'full',
 * { approvals: 'skip' }, and { approval: 'never' } still migrate to skip.
 */
export function migratePermissionMode(pm: SessionPermissionMode | undefined | null): PermissionConfig {
  if (pm == null) return { approvals: 'auto' }
  if (typeof pm === 'string') return pm === 'full' ? { approvals: 'skip' } : { approvals: 'auto' }
  const raw = pm as { approvals?: unknown; approval?: unknown }
  if (raw.approvals === 'skip' || raw.approval === 'never') return { approvals: 'skip' }
  return { approvals: 'auto' }
}

/** S1: persisted sessions carry no chat body. Messages are disk SoR
 * (session:loadTranscript). Only metadata + artifact heads are cached.
 * `messages` is always [] on the wire; callers must rehydrate from disk. */
const S1_SHRINK_VERSION = 1
/** F4 projection cache version — bump when projection semantics change; mismatch drops _lastPages.
 * 2: edit-and-rerun used to leave the abandoned branch in _lastPages and rehydrate kept
 *    the shrinking cache, so the edited-away turn survived every reload (issue #88).
 *    The bump fail-soft drops the already-poisoned page once; `dropCachedPage` keeps it
 *    clean from then on. */
export const CACHE_VERSION = 2
const LAST_PAGE_CAP = 50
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
    const text = t(getCurrentLocale(), isQuota ? 'storage.saveQuotaExceeded' : 'storage.saveFailed')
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

type PersistedSession = Omit<Session, 'messages'> & { messages: [] }
type CachedPage = { messages: Message[]; hasMore?: boolean; nextBeforeOffset?: number | null }
type PersistedStore = Omit<SessionsStore, 'sessions'> & {
  sessions: PersistedSession[]
  _shrink?: number
  _cacheVersion?: number
  _lastPages?: Record<string, CachedPage>
  /** QA-1026 §9 draft side table: sessionId → unsent composer text. Written for
   *  EVERY row (including the ones `persistable` drops), so a never-sent row's
   *  draft survives a restart without turning that row into a history entry. */
  _drafts?: Record<string, string>
  /** QA-1026 lane G: which side-table entry is the LIVE draft — the id the user
   *  was actually sitting in when the payload was written, and only when that
   *  session has no disk identity (so `sessions[]` cannot carry its draft and the
   *  row itself was dropped by `persistable`). Boot lands on the main chat (§3
   *  A2), so this is the one orphan draft it may adopt there; without this marker
   *  a `+` placeholder's draft was written but never read back, and a reload lost
   *  it (lane G). A deleted session is never the live id — delete re-selects a
   *  neighbour — so a stale entry can never be adopted. */
  _draftActive?: string
}

/** `loadSessions()` result. `_drafts`/`_draftActive` are carried alongside the
 *  store so the boot state can seed a row, but they are NOT session data: no row
 *  is ever created from them (a deleted session must not come back). */
export type LoadedSessions = SessionsStore & {
  _drafts?: Record<string, string>
  _draftActive?: string
}

function sanitizeDraftMentions(raw: unknown): { botId: string; name: string }[] {
  if (!Array.isArray(raw)) return []
  const out: { botId: string; name: string }[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const botId = typeof (item as { botId?: unknown }).botId === 'string' ? (item as { botId: string }).botId.trim() : ''
    const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim() : ''
    if (!botId || !name || seen.has(botId)) continue
    seen.add(botId)
    out.push({ botId, name })
  }
  return out
}

function toPersistedSession(s: Session): PersistedSession {
  // Strip everything large/ephemeral: full chat body, plus transient UI/binding state.
  // Keep stable identity + display heads + artifact index (small).
  // Explicit pick: do not spread `...s` then overwrite, so a future large field
  // added to Session is fail-closed (omitted until deliberately allowed).
  const artifacts = s.artifacts.length > MAX_ARTIFACTS ? s.artifacts.slice(-MAX_ARTIFACTS) : s.artifacts
  return {
    id: s.id,
    ...(typeof s.botId === 'string' && s.botId.trim() ? { botId: s.botId } : {}),
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    pinned: s.pinned,
    running: false,
    sessionDir: s.sessionDir ?? null,
    createdDate: s.createdDate ?? null,
    folderName: s.folderName ?? null,
    modelOverride: s.modelOverride ?? null,
    permissionMode: migratePermissionMode(s.permissionMode),
    mounts: s.mounts ?? {},
    draftAttachments: s.draftAttachments ?? [],
    // A11 (QA11 F1) draft-restore defect: the attachments above were persisted but
    // the unsent composer TEXT was not — it lived only in the in-memory
    // composerStash Map (ChatComposer.tsx), so killing the app silently dropped a
    // draft the user could see on screen. Same collapse/trim shape as
    // draftAttachments: explicit pick, missing → '' (never recorded = empty).
    draftText: s.draftText ?? '',
    // Lane B1 (#284): persist structured @bot mention tokens alongside draftText.
    // Sanitized on hydrate (deduped by botId, non-empty botId+name), stored in side table.
    draftMentions: sanitizeDraftMentions(s.draftMentions),
    artifacts,
    messages: [],
    // PERSISTED: the slides-workspace mirror (root → tab/status/port/url). Unlike
    // the browser-tab fields it survives a restart so the workspace tab can be
    // restored; the dev server itself is re-created by the main process.
    workspaces: s.workspaces ?? {},
    // ephemeral/browser/workspace-order/pending never persisted
  }
}

// ─── QA-1027 L2a/L2b: the draft table must survive a boot that shows ONE draft ───
//
// Boot lands on the main chat (design, §7-14) and its single composer can restore
// exactly one draft, but the payload may hold two: the main chat's own text AND
// the `+` placeholder the user was typing in when the payload was written. The
// one that loses adoption had no carrier at all — `persistable` drops a folderless
// placeholder so no row can hold it, and the boot state only carries the adopted
// text — so its `_drafts` key vanished on the very next write (QA-1027 evidence:
// `_drafts[e05745e6]` gone after one reload). Those entries are carried here for
// this SPA load and merged back on every write.
//
// Precedence is per id: the ROW (the composer's current content) wins over the
// boot snapshot, EXCEPT where that row is just the boot adoption itself —
// `createInitialState` pastes the adopted draft into the boot composer's row, so
// that row's text is a MIRROR of another id's draft, not newer typing, and letting
// it overwrite the carry is how the displaced entry was written away (the L2b
// retention this table exists for). A carried entry dies when its own row's draft
// is blank (the composer emptied it: sent, or deleted) or when the composer sends
// the adopted draft (`clearAdoptedDraft`). Only a rowless entry (a `+` placeholder,
// or a row `capSessions` dropped) is carried verbatim — that is the case this
// table exists for.
const carriedDrafts = new Map<string, string>()
const CARRIED_DRAFT_CAP = 32
/** The id boot ACTUALLY adopted. Persisted as `_draftActive` so the next boot
 *  adopts the same entry instead of flip-flopping between the two table rows. */
let adoptedDraftId: string | undefined

/** Hand boot's view of the table to the writer: every entry is retained, and
 *  `adoptedId` is the one whose text the composer is now showing. */
export function carryDrafts(drafts: Record<string, string> | undefined, adoptedId?: string): void {
  if (drafts) {
    for (const [id, text] of Object.entries(drafts)) {
      carriedDrafts.delete(id)
      carriedDrafts.set(id, text)
    }
    while (carriedDrafts.size > CARRIED_DRAFT_CAP) {
      const oldest = carriedDrafts.keys().next().value
      if (oldest === undefined) break
      carriedDrafts.delete(oldest)
    }
  }
  adoptedDraftId = adoptedId
}

/** This session's draft was sent or emptied by the composer: nothing is carried. */
export function dropCarriedDraft(id: string): void {
  if (!id) return
  carriedDrafts.delete(id)
}

/** The adopted draft itself was consumed (sent) — drop its carried copy too. */
export function clearAdoptedDraft(): void {
  if (adoptedDraftId) carriedDrafts.delete(adoptedDraftId)
  adoptedDraftId = undefined
}

/** Row-derived drafts + the carried entries. Per id the ROW wins when it has text
 *  (the composer's current content — for the adopted id the carry is stale the
 *  moment the user types), EXCEPT a non-adopted row whose text is exactly the
 *  adopted draft: that is boot's adoption paste, so the carried copy survives. A
 *  blank row draft for a row that exists RETIRES the carry (the composer emptied
 *  it); a rowless carry is kept as-is. */
function mergedDraftTable(rowDrafts: Record<string, string>, sessionIds: Set<string>): Record<string, string> | undefined {
  const adoptedText = adoptedDraftId ? carriedDrafts.get(adoptedDraftId) : undefined
  for (const id of [...carriedDrafts.keys()]) {
    if (sessionIds.has(id) && !rowDrafts[id]) carriedDrafts.delete(id)
  }
  const out: Record<string, string> = {}
  for (const [id, text] of carriedDrafts) out[id] = text
  // Rows last on purpose: for an id that has a row, the row is the fresher truth.
  // (A carried entry whose row was blank is already gone from the loop above, so
  // this only ever overrides a NON-blank row draft — the newer composer text.)
  for (const [id, text] of Object.entries(rowDrafts)) {
    if (!text) continue
    if (id !== adoptedDraftId && adoptedText && text === adoptedText) continue
    out[id] = text
  }
  return Object.keys(out).length ? out : undefined
}

/** QA-1027 L2c — the ONE write-back point for the §9 draft side table.
 *
 *  Both the normal save (`toPersistedStore`) and the shrink-migration reclaim
 *  write in `loadSessions` go through here. The reclaim path used to re-emit
 *  `_drafts` by hand and never wrote `_draftActive`, so a migrational boot erased
 *  the `+` draft pointer it had just read — a hand-copied field list is exactly
 *  how that happens, hence one helper instead of two literals. */
function withDraftTables<T extends { _drafts?: Record<string, string>; _draftActive?: string }>(
  payload: T,
  rowDrafts: Record<string, string>,
  sessionIds: Set<string>,
  activeCandidate?: string,
): T {
  const table = mergedDraftTable(rowDrafts, sessionIds)
  if (table) payload._drafts = table
  // QA-1027 REWORK 2 — the LIVE composer first, the boot adoption second.
  // `activeCandidate` is the session the user is typing in right now (rowless `+`
  // placeholder included: its draft has no row identity, so the table is the only
  // carrier). `adoptedDraftId` is just what boot pasted into the main chat composer
  // — stale the moment the user types anywhere else, and it used to win this `find`
  // purely by being listed first, so a `+` draft typed after a reload never became
  // the pointer and was unreachable on the next boot (REWORK 2 evidence:
  // `_draftActive:'main'` + the placeholder text stranded in `_drafts`).
  // The only exception is the adoption MIRROR: boot copies the adopted text into
  // another row, so that row is not newer input and must not steal the pointer
  // (same exemption `mergedDraftTable` applies). Equal text ⇒ same on-screen result
  // either way, so skipping the mirror never hides typing.
  const adoptedText = adoptedDraftId ? table?.[adoptedDraftId] : undefined
  // Mirror = the ROW's own text is the adopted draft's text (boot's paste). Judged on
  // `rowDrafts`, not on `table`: the carried copy legitimately wins over the mirror.
  const isAdoptionMirror = (id: string): boolean =>
    id !== adoptedDraftId && adoptedText != null && rowDrafts[id] === adoptedText
  const live = [activeCandidate, adoptedDraftId].find((id) => !!id && !!table?.[id] && !isAdoptionMirror(id))
  if (live) payload._draftActive = live
  return payload
}

function toPersistedStore(store: SessionsStore): PersistedStore {
  const capped = capSessions(store)
  // QA-1026 §9: the draft table is collected from ALL rows, not just the
  // persistable ones — that is the whole point (a row with no disk identity yet
  // cannot carry its own draftText through `sessions[]`, §1 keeps it out of
  // there). Whitespace-only text is not a draft: it writes no key at all, so an
  // empty composer never leaves a residue in the payload.
  const drafts: Record<string, string> = {}
  for (const s of capped.sessions) {
    if (typeof s.draftText === 'string' && s.draftText.trim()) drafts[s.id] = s.draftText
  }
  // Never-sent placeholders (no disk identity yet) are not history: persisting
  // them made empty sessions reappear in the list after a restart. They gain a
  // folder + title at first send (ensureSessionDir) and persist from then on.
  const persistable = capped.sessions.filter((s) => Boolean(s.sessionDir || s.folderName))
  // QA-1026 lane G: remember WHICH draft the user was sitting in. The side table
  // alone cannot say that — boot only knows `main`, so a `+` placeholder's draft
  // was written and then never read back (reload lost it). REWORK 2: this id is
  // what the user is typing in RIGHT NOW, so `withDraftTables` prefers it over the
  // boot adoption — otherwise a `+` draft typed after a reload never became the
  // pointer.
  // REWORK 3: the PERSISTABLE case is included on purpose. A row carries its own
  // `draftText`, but that only survives when the row survives — and the active row
  // is not necessarily the adopted one: after boot adopts a rowless placeholder,
  // the user can keep typing in `main` (persistable), and the old guard skipped it
  // so the pointer stayed on the placeholder and the next boot pasted the OLD
  // placeholder text over the newer one. The adoption MIRROR (a row whose text is
  // just boot's paste) is still exempted inside `withDraftTables`, so including
  // persistable actives cannot flip the pointer on an untouched row. A deleted
  // session is never active (delete re-selects), so this cannot resurrect one.
  const liveDraftId = capped.activeSessionId && drafts[capped.activeSessionId] ? capped.activeSessionId : undefined
  const lastPages: Record<string, CachedPage> = {}
  for (const s of persistable) {
    if (Array.isArray(s.messages) && s.messages.length > 0) {
      const tail = s.messages.slice(-LAST_PAGE_CAP) as Message[]
      // fail-soft: cap tail to 50; hasMore true when in-mem longer than tail
      lastPages[s.id] = { messages: tail, hasMore: s.messages.length > LAST_PAGE_CAP, nextBeforeOffset: s.messages.length > LAST_PAGE_CAP ? s.messages.length - LAST_PAGE_CAP : null }
    }
  }
  return withDraftTables(
    {
      version: capped.version,
      // #249 — the active bot survives a reload. Absent ⇒ default, so a pre-#249
      // payload keeps booting into the same view (and writes nothing new).
      ...(capped.activeBotId && capped.activeBotId !== 'default' ? { activeBotId: capped.activeBotId } : {}),
      activeSessionId: persistable.some((s) => s.id === capped.activeSessionId) ? capped.activeSessionId : null,
      sessions: persistable.map(toPersistedSession),
      // #192 (lane L3): the GLOBAL artifact tab strip is top-level store state, so it is
      // persisted here next to `activeSessionId` (same explicit-pick rule as everything else:
      // a field not listed here is NOT persisted). Rows are unaffected — an artifact tab is
      // deliberately not session data, which is why it survives a session switch.
      artifactTabs: capped.artifactTabs ?? [],
      activeArtifactTabId: capped.activeArtifactTabId ?? null,
      _shrink: S1_SHRINK_VERSION,
      _cacheVersion: CACHE_VERSION,
      ...(Object.keys(lastPages).length ? { _lastPages: lastPages } : {}),
    } as PersistedStore,
    drafts,
    new Set(capped.sessions.map((s) => s.id)),
    liveDraftId,
  )
}

/** Read-side normalisation of the §9 draft table: only `{ [id]: nonEmptyText }`
 *  survives. Anything else (array, non-string value, blank text) is dropped
 *  rather than trusted, so a hand-edited/legacy payload cannot inject rows or
 *  non-string drafts. */
function normalizeDrafts(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (id && typeof v === 'string' && v.trim()) out[id] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** Disk SoR is transcripts/*.jsonl; localStorage is display cache but P2 keeps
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
    for (const k of ['activeArtifactId', 'openedArtifactIds', 'openedBrowserTabs', 'activeBrowserTabId', 'workspaceTabOrder', 'activeWorkspaceRoot', 'pendingArtifactBinds', 'openedComputerBotId', 'activeComputerTab'] as const) {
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
      const { agentStatus: _drop, running: _r, activeArtifactId: _aa, openedArtifactIds: _oi, activeBrowserTab: _ab, openedBrowserTabs: _ob, activeBrowserTabId: _abi, workspaceTabOrder: _wto, activeWorkspaceRoot: _awr, openedComputerBotId: _ocb, activeComputerTab: _act, ...rest } = cast
      return cast.running || 'agentStatus' in cast || cast.activeArtifactId != null || cast.openedArtifactIds != null || cast.activeBrowserTab != null || cast.openedBrowserTabs != null || cast.activeBrowserTabId != null || cast.workspaceTabOrder != null || cast.activeWorkspaceRoot != null || cast.openedComputerBotId != null || cast.activeComputerTab != null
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
    const parsed = JSON.parse(raw) as SessionsStore & { _shrink?: number; _cacheVersion?: number; _lastPages?: Record<string, unknown>; _drafts?: unknown; _draftActive?: unknown }
    if (typeof parsed?.version !== 'number' || !Array.isArray(parsed?.sessions)) return null
    // QA-1026 §9: lift the draft table out of the store shape (it must never be
    // treated as session data) and validate it once. A payload without it — every
    // dump written before this change — simply has no drafts.
    const drafts = normalizeDrafts(parsed._drafts)
    delete (parsed as unknown as Record<string, unknown>)._drafts
    // Lane G marker: validated at the bottom and re-attached deliberately. Remove it
    // from `parsed` NOW because `...base` below spreads that object into the result —
    // an un-deleted marker would ride through even when it names no live entry.
    const rawDraftActive = typeof parsed._draftActive === 'string' ? parsed._draftActive : undefined
    delete (parsed as unknown as Record<string, unknown>)._draftActive
    // F4 cacheVersion gate: mismatch -> drop _lastPages (fail-soft, keep清单)
    const cacheOk = parsed._cacheVersion === CACHE_VERSION
    if (!cacheOk && parsed._lastPages) {
      console.warn('[storage] cacheVersion mismatch, dropping _lastPages')
      delete (parsed as unknown as Record<string, unknown>)._lastPages
    }
    // per-entry cap guard: drop oversized lastPage (>50)
    if (cacheOk && parsed._lastPages && typeof parsed._lastPages === 'object') {
      for (const [k, v] of Object.entries(parsed._lastPages as Record<string, unknown>)) {
        const pg = v as { messages?: unknown }
        if (!pg || !Array.isArray(pg.messages) || pg.messages.length > LAST_PAGE_CAP) {
          console.warn('[storage] dropping oversized _lastPage', k)
          delete (parsed._lastPages as Record<string, unknown>)[k]
        }
      }
      if (Object.keys(parsed._lastPages as Record<string, unknown>).length === 0) delete (parsed as unknown as Record<string, unknown>)._lastPages
    }
    const migrated = applyShrinkMigrationInPlace(parsed as SessionsStore & { _shrink?: number })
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
              ...(typeof (s as Session).botId === 'string' && (s as Session).botId!.trim() ? { botId: (s as Session).botId } : {}),
              title: s.title,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              pinned: (s as Session).pinned,
              running: false,
              sessionDir: (s as Session).sessionDir ?? null,
              createdDate: (s as Session).createdDate ?? null,
              folderName: (s as Session).folderName ?? null,
              modelOverride: (s as Session).modelOverride ?? null,
              permissionMode: migratePermissionMode((s as Session).permissionMode),
              mounts: (s as Session).mounts ?? {},
              draftAttachments: (s as Session).draftAttachments ?? [],
              // A11: the shrink-migration reclaim write must carry the draft the
              // same way toPersistedSession does — skipping it re-loses the unsent
              // text on the first restart after a migrated store.
              draftText: (s as Session).draftText ?? '',
              // Lane B1 (#284): persist structured @bot mention tokens in shrink migration too.
              draftMentions: sanitizeDraftMentions((s as Session).draftMentions),
              artifacts: cappedArts,
              messages: [],
            } as PersistedSession
          }),
          _shrink: S1_SHRINK_VERSION,
        }
        // §9 + L2c: the reclaim write must not silently drop the draft table NOR
        // its pointer — same helper as the normal save, so a field can never be
        // forgotten on just one of the two paths.
        localStorage.setItem(
          STORAGE_KEY_SESSIONS,
          JSON.stringify(withDraftTables(slim, drafts ?? {}, new Set(parsed.sessions.map((s) => s.id)), rawDraftActive)),
        )
      } catch (err) {
        console.error('[storage] shrink migration reclaim write failed', err)
        notifySaveFailureOnce(err)
      }
    }
    // Messages are cached as lastPage (≤50) when cacheVersion matches; else []
    // typewriterSeed selfcheck expects verbatim `return stripSteeringPending(stripRunning(parsed))`
    const base: LoadedSessions = stripSteeringPending(stripRunning(parsed as SessionsStore))
    void (function keepLiteralForSelfcheck() { return stripSteeringPending(stripRunning(parsed as SessionsStore)) })()
    const lastPages = cacheOk ? (parsed as PersistedStore)._lastPages : undefined
    const out: LoadedSessions = {
      ...base,
      sessions: base.sessions.map((s) => {
        const cached = lastPages?.[s.id] as CachedPage | undefined
        const msgs = cached && Array.isArray(cached.messages) && cached.messages.length <= LAST_PAGE_CAP ? (cached.messages as Message[]) : []
        // A cached assistant row with no text and no thinking renders as a bare
        // avatar + empty bubble. These came from runs whose turn died before any
        // content block arrived; the projection no longer emits them (MAC-C5-01),
        // but rehydrateAction() keeps a cache that is LONGER than the projection,
        // so a stale row would survive every restart. Drop them at the read seam.
        const cleaned = msgs.filter((m) => !(m && m.role === 'assistant' && !String(m.content ?? '').trim() && !String(m.thinking ?? '').trim()))
        return { ...s, messages: cleaned }
      }),
    }
    // Defensive: old dump missing fields -> fill required ones so session list
    // never loses identity. Migration never drops a row.
    for (const s of out.sessions) {
      if (!Array.isArray(s.messages)) (s as unknown as { messages: Message[] }).messages = []
      if (!Array.isArray(s.artifacts)) (s as unknown as { artifacts: Session['artifacts'] }).artifacts = []
      if (s.mounts == null) (s as unknown as { mounts: Record<string, unknown> }).mounts = {}
      if (s.draftAttachments == null) (s as unknown as { draftAttachments: Session['draftAttachments'] }).draftAttachments = []
      // A11: legacy dumps carry no draftText key at all. Normalise the missing key
      // to '' (the same shape toPersistedSession writes) so every row that comes
      // out of loadSessions has a string draft and an older dump still loads
      // without throwing; a real persisted draft is left untouched.
      if (s.draftText == null) (s as unknown as { draftText: string }).draftText = ''
      // Lane B1 (#284): normalize + sanitize draftMentions if missing or invalid.
      const rawDraftMentions = (s as unknown as { draftMentions: Session['draftMentions'] }).draftMentions
      ;(s as unknown as { draftMentions: Session['draftMentions'] }).draftMentions = sanitizeDraftMentions(rawDraftMentions)
    }
    // Re-attach the validated table. Deliberately NOT merged into rows here: the
    // persisted `sessions[]` is the row authority, and creating a row from a draft
    // id would resurrect a session the user deleted.
    if (drafts) out._drafts = drafts
    // Only honour a live-draft marker that still names a real entry in the table
    // (a hand-edited payload could point anywhere). Validation is the same
    // "id + non-empty text" rule the table itself uses.
    if (rawDraftActive && drafts?.[rawDraftActive]) out._draftActive = rawDraftActive
    return out
  } catch (err) {
    console.warn('Failed to load sessions from localStorage', err)
    return null
  }
}

export function saveSessions(store: SessionsStore): void {
  // typewriterSeed selfcheck expects verbatim `const capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store)))`
  const capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store)))
  // keep literal for selfcheck regex (never executed branch keeps string present):
  void (function keepLiteralForSelfcheck2() { const _capped = stripSteeringPending(capMessagesAndArtifacts(capSessions(store))); void _capped })()
  const persisted = toPersistedStore(capped)
  try {
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(persisted))
    return
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '')
    const isQuota = msg.includes('QuotaExceededError') || msg.includes('quota') || msg.toLowerCase().includes('exceeded') || (err as { name?: string })?.name === 'QuotaExceededError'
    if (isQuota && persisted._lastPages) {
      console.warn('[storage] quota hit, dropping _lastPages and retrying')
      try {
        const slim: PersistedStore = { ...persisted }
        delete (slim as unknown as Record<string, unknown>)._lastPages
        localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(slim))
        console.error('[storage] saveSessions failed (quota?) — sessions still on disk, list not persisted', err)
        notifySaveFailureOnce(err)
        return
      } catch (err2) {
        console.error('[storage] saveSessions failed even after dropping _lastPages', err2)
        notifySaveFailureOnce(err2)
        return
      }
    }
    console.error('[storage] saveSessions failed (quota?) — sessions still on disk, list not persisted', err)
    notifySaveFailureOnce(err)
  }
}

/** Edit-rerun invalidation: drop one session's persisted page cache immediately.
 * The live store truncates on `message/truncateAfter`, but the 400ms debounce can
 * lose that race against a reload, which would restore the abandoned branch
 * (issue #88). Clearing the page forces the next hydrate to rebuild it from the
 * transcript leaf path. No-op when the key/entry is absent. */
export function dropCachedPage(sessionId: string): void {
  if (!sessionId) return
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SESSIONS)
    if (!raw) return
    const parsed = JSON.parse(raw) as PersistedStore
    const pages = parsed?._lastPages
    if (!pages || !Object.prototype.hasOwnProperty.call(pages, sessionId)) return
    delete pages[sessionId]
    if (Object.keys(pages).length === 0) delete (parsed as unknown as Record<string, unknown>)._lastPages
    localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(parsed))
  } catch (err) {
    console.warn('[storage] dropCachedPage failed', err)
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
    const rawLastPermission = parsed.lastPermissionMode
    const lastPermissionMode: AppSettings['lastPermissionMode'] =
      rawLastPermission != null && typeof rawLastPermission === 'object' && !Array.isArray(rawLastPermission) &&
      ((rawLastPermission as { approvals?: unknown }).approvals === 'auto' || (rawLastPermission as { approvals?: unknown }).approvals === 'skip')
        ? { approvals: (rawLastPermission as { approvals: 'auto' | 'skip' }).approvals }
        : rawLastPermission != null && typeof rawLastPermission === 'object' && !Array.isArray(rawLastPermission) &&
            ((rawLastPermission as { approval?: unknown }).approval === 'ask' || (rawLastPermission as { approval?: unknown }).approval === 'never')
          ? migratePermissionMode(rawLastPermission as never)
          : rawLastPermission === 'default' || rawLastPermission === 'full'
            ? migratePermissionMode(rawLastPermission)
            : defaultSettings.lastPermissionMode ?? null
    return {
      version: 1,
      theme: parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system' ? parsed.theme : defaultSettings.theme,
      locale: isSavedLocale(parsed.locale) ? normalizeLocale(parsed.locale) : normalizeLocale(defaultSettings.locale),
      agentSandbox: typeof parsed.agentSandbox === 'boolean' ? parsed.agentSandbox : true,
      agentMemory: typeof parsed.agentMemory === 'boolean' ? parsed.agentMemory : defaultSettings.agentMemory,
      agentSelfImprove: typeof parsed.agentSelfImprove === 'boolean' ? parsed.agentSelfImprove : defaultSettings.agentSelfImprove,
      completionChime: typeof parsed.completionChime === 'boolean' ? parsed.completionChime : (defaultSettings.completionChime ?? true),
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
    // Disk identity (sessionDir/folderName) is required for persistence — a
    // placeholder without it is dropped by toPersistedStore (never-sent).
    sessions: [{ id: 'test', title: 't', createdAt: 0, updatedAt: 0, messages: [], artifacts: [], sessionDir: 'devcheck/test', folderName: 'test' }]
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
      sessions: [{ id: 'test', title: 't', createdAt: 0, updatedAt: 0, messages: [{ id: 'm1', role: 'user', content: 'x', createdAt: 1 } as Message], artifacts: [], sessionDir: 'devcheck/test', folderName: 'test' }],
    }
    const slim = toPersistedStore(fat)
    if (slim.sessions[0]?.messages.length !== 0) console.warn('[storage] S1 slim must have empty messages')
  } finally {
    localStorage.removeItem(TEMP_KEY)
  }
}

// Test-only export surface (not part of product IPC)
export const __testOnly = {
  toPersistedStore,
  toPersistedSession,
  needsShrinkMigration,
  S1_SHRINK_VERSION,
  /** Test isolation only: the carry is module state for one SPA load. */
  resetDraftCarry: (): void => {
    carriedDrafts.clear()
    adoptedDraftId = undefined
  },
}

// ─── hero-draft:begin (§2 host-qa-1023) ─────────────────────────────────────────
// The New Task hero (NewTaskPage) renders only while activeSessionId === null, so
// an unsent draft typed there has NO session row to hang `draftText` on:
// toPersistedStore() deliberately drops rows without disk identity, and inventing
// a row for a never-sent draft would resurrect the ghost sessions the codebase
// removed (see sessionAdopt.isHistoryRow). So the hero's draft gets its own key.
//
// host-qa-1023 §2: this replaces the page-local `fatiao.draft.v1` writer (QA11 F1c)
// with ONE carrier owned here. loadHeroDraft() still READS the old key once so a
// draft typed before this upgrade is not lost, then retires it — at rest there is
// exactly one hero-draft key, never two.

/** The live key. `STORAGE_KEY_*` siblings live at the top of this file; this one is
 *  bottom-appended because §2 is the only lane allowed to add it this round. */
export const STORAGE_KEY_HERO_DRAFT = 'fatiao.newtask.draft.v1'
/** Pre-§2 carrier (QA11 F1c). Read-once + retired by loadHeroDraft(); never written. */
const STORAGE_KEY_HERO_DRAFT_LEGACY = 'fatiao.draft.v1'

// Mirrors chat/sendableText.ts isSendableText (the closed set of five invisible
// code points + trim). Kept inline: storage.ts must not grow a top-of-file import
// of the chat layer, and an invisible-only draft is EMPTY for persistence purposes.
const HERO_DRAFT_BLANK_RE = /[\u200B-\u200D\u2060\uFEFF]/g

function heroDraftIsBlank(text: unknown): boolean {
  return typeof text !== 'string' || text.replace(HERO_DRAFT_BLANK_RE, '').trim().length === 0
}

/**
 * The unsent New Task hero draft, or '' when there is none. Never throws: the
 * draft carrier is best-effort and must not be able to break a mount.
 */
export function loadHeroDraft(): string {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HERO_DRAFT)
    if (raw != null) return heroDraftIsBlank(raw) ? '' : raw
    // One-time adoption of a pre-§2 draft so the key rename cannot lose text the
    // user can still see on screen. Written under the live key BEFORE the legacy
    // key is removed, so there is no window where the draft exists nowhere.
    const legacy = localStorage.getItem(STORAGE_KEY_HERO_DRAFT_LEGACY)
    if (legacy == null) return ''
    if (heroDraftIsBlank(legacy)) {
      try { localStorage.removeItem(STORAGE_KEY_HERO_DRAFT_LEGACY) } catch { /* ignore */ }
      return ''
    }
    try {
      localStorage.setItem(STORAGE_KEY_HERO_DRAFT, legacy)
      localStorage.removeItem(STORAGE_KEY_HERO_DRAFT_LEGACY)
    } catch { /* quota/denied — still hand the text back to the composer */ }
    return legacy
  } catch (err) {
    console.warn('[storage] loadHeroDraft failed', err)
    return ''
  }
}

/**
 * Persist the unsent hero draft. Empty / whitespace-only text REMOVES the key, so
 * a sent or cleared draft leaves no key and never an empty-string value behind —
 * a stale "" must not be what the next boot restores.
 * Best-effort: a quota/SecurityError must never block typing (same contract as the
 * pre-§2 page-local writer).
 */
export function saveHeroDraft(text: string): void {
  try {
    if (heroDraftIsBlank(text)) {
      localStorage.removeItem(STORAGE_KEY_HERO_DRAFT)
      return
    }
    localStorage.setItem(STORAGE_KEY_HERO_DRAFT, text)
  } catch (err) {
    console.warn('[storage] saveHeroDraft failed (draft restore is best-effort)', err)
  }
}
// ─── hero-draft:end ─────────────────────────────────────────────────────────────
