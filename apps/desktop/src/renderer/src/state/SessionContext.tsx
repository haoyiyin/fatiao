import { createContext, useCallback, useContext, useMemo, useReducer, useEffect, useRef, useState, type Dispatch, type ReactNode } from 'react'
import type { SessionAction, SessionsStore, Session, Message, Artifact, ArtifactTab, ModelOverride, ContextUsage as SessionContextUsage } from '../types/session'
import { loadSessions, saveSessions, loadSettings, migratePermissionMode, carryDrafts, type LoadedSessions } from './storage'
import { isBackgroundSessionId } from './sessionCap'
import { MAIN_CHAT_ID, MAIN_CHAT_TITLE, DEFAULT_BOT_ID, botIdFromMainChatId, isMainChat, mainChatId, newSessionId } from './mainChat'
import { projectSessionView } from '@fatiao/shared'
import { attachArtifactsHeuristic, uniqueArtifactIds, mergeArtifactIntoSessions, isUserUploadArtifact } from './sessionHistory'
import { dedupeSessionRows } from './sessionAdopt'
import { applyWorkspaceState, mergeWorkspaceMirror } from './workspaceMirror'
import { t } from '../i18n/i18n'
// #177：主动消息已删除 ⇒ 不再 import normalizeProactivePayload / toProactiveChatMessage
// （proactiveMessage.ts 的纯映射函数保留，它自己的 selfcheck 还在打）。

/**
 * Durable per-message UI metadata mirrored into ui-events on append. These are
 * fields of the host Message model that pi's transcript does not carry; the
 * projection (packages/shared/src/sessionProjection.ts) applies them back by
 * message id on reload. Add a field here when a new message field must survive
 * a restart. Empty arrays are skipped; booleans persist both states.
 */
const DURABLE_MESSAGE_FIELDS = [
  'attachments',
  'artifactIds',
  'thinkingCollapsed',
  'thinkingStartedAt',
  'thinkingDurationMs',
  'knowledgeBases',
  'kbSegments',
  'annotations',
  'reactions',
  'durationMs',
] as const

/**
 * Self-heal duplicate cards: once a user message carries attachments with an
 * artifactId, that artifact belongs to the user bubble, not to any assistant
 * row (which would render a second left-side card).
 */
function stripUserAttachmentIdsFromAssistants(
  messages: Message[],
  attachments: Message['attachments'],
): Message[] {
  const ids = new Set<string>()
  for (const att of attachments ?? []) {
    const id = typeof att?.artifactId === 'string' ? att.artifactId : ''
    if (id) ids.add(id)
  }
  if (ids.size === 0) return messages
  let changed = false
  const next = messages.map((m) => {
    if (m.role !== 'assistant' || !m.artifactIds?.length) return m
    const filtered = m.artifactIds.filter((id) => !ids.has(id))
    if (filtered.length === m.artifactIds.length) return m
    changed = true
    return { ...m, artifactIds: filtered.length > 0 ? filtered : undefined }
  })
  return changed ? next : messages
}
// --- workspaceTabOrder helpers (display + activation order only) ---

type TabEntry = { kind: 'artifact' | 'browser' | 'workspace' | 'computer'; id: string }

function appendTab(order: TabEntry[] | undefined, entry: TabEntry): TabEntry[] {
  const list = order ?? []
  // Selecting an already-open tab does NOT move it.
  if (list.some((e) => e.kind === entry.kind && e.id === entry.id)) return list
  return [...list, entry]
}

/** Remove one computer entry from order (used when closing/selecting). */
function removeComputerTab(order: TabEntry[] | undefined, botId: string): TabEntry[] {
  const list = order ?? []
  return list.filter((e) => !(e.kind === 'computer' && e.id === botId))
}

function removeTab(order: TabEntry[] | undefined, kind: 'artifact' | 'browser' | 'workspace', id: string): TabEntry[] {
  const list = order ?? []
  return list.filter((e) => !(e.kind === kind && e.id === id))
}

/** Previous entry, else the one that slides into this index after removal. */
function neighborAfterRemove(
  before: TabEntry[],
  kind: 'artifact' | 'browser' | 'workspace' | 'computer',
  id: string,
): TabEntry | null {
  const idx = before.findIndex((e) => e.kind === kind && e.id === id)
  const next = before.filter((e) => !(e.kind === kind && e.id === id))
  if (next.length === 0) return null
  if (idx <= 0) return next[0] ?? null
  return next[idx - 1] ?? next[0] ?? null
}

// --- #192 (lane L3): the GLOBAL artifact tab strip --------------------------------------
//
// Artifact tabs used to live on `Session` (`openedArtifactIds` + `activeArtifactId`), so one
// set per chat session and a Library page could not share them. They are now TWO top-level
// store fields — `artifactTabs` (ordered, `{ id, sessionId }` where `sessionId` is only the
// tab's OWNER) and `activeArtifactTabId` — one strip shared by the chat right panel and the
// Library, kept by `session/select` / `session/open` / `session/clearActive` and pruned by
// `session/delete` only for the deleted session's OWN tabs (the artifacts themselves survive:
// issue #192 §0.4). Browser tabs and slides-workspace tabs are unchanged, still per-session.

/** The store's tab list, or the empty list for a pre-#192 store / a hand-built one. */
export function artifactTabsOf(store: { artifactTabs?: ArtifactTab[] }): ArtifactTab[] {
  return Array.isArray(store.artifactTabs) ? store.artifactTabs : []
}

/**
 * Boot normalisation of the persisted tab fields. Only `{id: nonEmptyString,
 * sessionId: string}` pairs survive (deduped by id, order kept), and an active id that
 * names no surviving tab becomes `null`. A pre-#192 payload has neither key ⇒ empty.
 * Exported so `state/artifactTabs.selfcheck.mjs` drives the REAL boot path.
 */
export function normalizeArtifactTabs(
  rawTabs: unknown,
  rawActive: unknown,
): { tabs: ArtifactTab[]; activeArtifactTabId: string | null } {
  const tabs: ArtifactTab[] = []
  const seen = new Set<string>()
  if (Array.isArray(rawTabs)) {
    for (const entry of rawTabs as unknown[]) {
      const t = entry as { id?: unknown; sessionId?: unknown } | null
      if (!t || typeof t !== 'object') continue
      if (typeof t.id !== 'string' || !t.id || seen.has(t.id)) continue
      seen.add(t.id)
      tabs.push({ id: t.id, sessionId: typeof t.sessionId === 'string' ? t.sessionId : '' })
    }
  }
  const active = typeof rawActive === 'string' && seen.has(rawActive) ? rawActive : null
  return { tabs, activeArtifactTabId: active }
}

/** Open a tab, or re-select the one already open: position is NEVER moved (same rule as
 *  `appendTab`), only a different owner is written. Returns the SAME array when nothing
 *  changed, so a re-click costs no re-render. */
export function openArtifactTab(tabs: ArtifactTab[], tab: ArtifactTab): ArtifactTab[] {
  const hit = tabs.find((t) => t.id === tab.id)
  if (!hit) return [...tabs, tab]
  if (hit.sessionId === tab.sessionId) return tabs
  return tabs.map((t) => (t.id === tab.id ? { ...t, sessionId: tab.sessionId } : t))
}

/** Drop one tab by id (the id IS the tab identity). */
export function closeArtifactTabId(tabs: ArtifactTab[], artifactId: string): ArtifactTab[] {
  return tabs.filter((t) => t.id !== artifactId)
}

/** Which tab of the global strip shows after `artifactId` is dropped (neighbour rule shared
 *  with the per-session order through `neighborAfterRemove`). `null` = nothing shows. */
export function neighborArtifactTabId(tabs: ArtifactTab[], artifactId: string): string | null {
  const before: TabEntry[] = tabs.map((t) => ({ kind: 'artifact', id: t.id }))
  const neighbor = neighborAfterRemove(before, 'artifact', artifactId)
  return neighbor && neighbor.kind === 'artifact' ? neighbor.id : null
}

/**
 * Write the global tab fields AND recompute the DEPRECATED per-session mirror
 * (`Session.activeArtifactId`, read by `layout/AppShell.tsx` — lane L4's file) in one place,
 * so the mirror can never diverge from the store: it is by definition
 * "the active tab id, on the row that owns it, and nowhere else".
 *
 * Identity-preserving: when neither the fields nor any row changes, the SAME state object is
 * returned (React bails out; the `artifactRemove` gate asserts this no-op contract).
 */
function syncArtifactTabState(
  state: SessionsStore,
  tabs: ArtifactTab[],
  activeArtifactTabId: string | null,
): SessionsStore {
  const ownerOfActive = activeArtifactTabId
    ? tabs.find((t) => t.id === activeArtifactTabId)?.sessionId ?? null
    : null
  let sessionsChanged = false
  const sessions = state.sessions.map((s) => {
    const mirror = activeArtifactTabId && s.id === ownerOfActive ? activeArtifactTabId : null
    if ((s.activeArtifactId ?? null) === mirror) return s
    sessionsChanged = true
    return { ...s, activeArtifactId: mirror }
  })
  const fieldsChanged =
    tabs !== artifactTabsOf(state) || (state.activeArtifactTabId ?? null) !== activeArtifactTabId
  if (!fieldsChanged && !sessionsChanged) return state
  return {
    ...state,
    artifactTabs: tabs,
    activeArtifactTabId,
    ...(sessionsChanged ? { sessions } : {}),
  }
}

/** Apply `fn` to ONE row, identity-preserving (same store object when `fn` returned its input). */
function mapSession(state: SessionsStore, sessionId: string, fn: (s: Session) => Session): SessionsStore {
  const idx = state.sessions.findIndex((s) => s.id === sessionId)
  if (idx < 0) return state
  const next = fn(state.sessions[idx])
  if (next === state.sessions[idx]) return state
  const sessions = [...state.sessions]
  sessions[idx] = next
  return { ...state, sessions }
}

/**
 * One seam for "the artifact tab is (no longer) the tab that shows".
 *  - `undefined` ⇒ the global fields are untouched (the mirror is still re-checked).
 *  - an id       ⇒ that tab becomes the active one.
 *  - `null`      ⇒ nothing shows, but ONLY when `sessionId` owns the active tab: a browser or
 *                 workspace tab taking over in session A must not deactivate an artifact tab
 *                 the Library opened from session B (that is the whole point of the global set).
 */
function setArtifactActivation(
  state: SessionsStore,
  sessionId: string,
  next: string | null | undefined,
): SessionsStore {
  const tabs = artifactTabsOf(state)
  const active = state.activeArtifactTabId ?? null
  if (next === undefined) return syncArtifactTabState(state, tabs, active)
  if (next === null) {
    if (!active) return state
    if (tabs.find((t) => t.id === active)?.sessionId !== sessionId) return state
    return syncArtifactTabState(state, tabs, null)
  }
  if (!tabs.some((t) => t.id === next)) return state
  return syncArtifactTabState(state, tabs, next)
}

/**
 * #157 — the ONE "this artifact tab is gone" rule, shared by `ui/closeArtifact` (user closes
 * the tab) and `artifact/remove` (main deleted the document).
 *
 * #192 (lane L3) moved the tab list itself to the GLOBAL store fields
 * (`artifactTabs` + `activeArtifactTabId`): one set of artifact tabs is shared by the chat
 * right panel and the Library page, and it survives a session switch. What is left here is
 * the *neighbour* rule: the per-session combined order (`ensureOrder`) still decides which
 * tab takes over, so a closed artifact tab can still reveal this session's browser tab —
 * exactly as before. The global strip's own order is the fallback for a tab whose owner
 * session no longer has a row (issue #192 §4.1: artifacts outlive their session).
 */
function closeArtifactTabGlobal(state: SessionsStore, artifactId: string): SessionsStore {
  const tabs = artifactTabsOf(state)
  const hit = tabs.find((t) => t.id === artifactId)
  if (!hit) {
    // Nothing to close. Repair only the case "the active id names a tab that is not there".
    return state.activeArtifactTabId === artifactId ? syncArtifactTabState(state, tabs, null) : state
  }
  const ownerRow = state.sessions.find((s) => s.id === hit.sessionId)
  const globalOrder: TabEntry[] = tabs.map((t) => ({ kind: 'artifact' as const, id: t.id }))
  const before: TabEntry[] = ownerRow ? ensureOrder(ownerRow, tabs) : globalOrder
  const wasActive = state.activeArtifactTabId === artifactId
  // Neighbour rule, in the order the user sees it: FIRST this session's own combined order
  // (an artifact of the same session, or one of its browser/workspace tabs — the qa7-8 "one
  // project = one tab" handover), and only when that order has nothing left, the neighbour in
  // the GLOBAL strip (issue #192 §4.1: artifacts outlive their session, so the tab the user is
  // looking at can well be owned by a session that has no row any more). In chat every artifact
  // tab belongs to one session, so the two agree and the chat path is unchanged.
  const sessionNeighbor = wasActive ? neighborAfterRemove(before, 'artifact', artifactId) : null
  const neighbor =
    sessionNeighbor ?? (wasActive ? neighborAfterRemove(globalOrder, 'artifact', artifactId) : null)
  const nextTabs = tabs.filter((t) => t.id !== artifactId)
  // Closing a tab that is NOT showing leaves the activation alone; closing the showing one moves
  // it to the neighbour (which may be one of the owner session's browser/workspace tabs, in which
  // case no artifact tab shows at all).
  const activeNext = wasActive ? (neighbor && neighbor.kind === 'artifact' ? neighbor.id : null) : state.activeArtifactTabId ?? null
  const sessions = state.sessions.map((s) => {
    let out = s
    // Drop the closed artifact entry from every session order that carries it. `ensureOrder`
    // fed from `nextTabs` already excludes it, so this is the one place the order is rewritten.
    if ((out.workspaceTabOrder ?? []).some((e) => e.kind === 'artifact' && e.id === artifactId)) {
      out = { ...out, workspaceTabOrder: ensureOrder(out, nextTabs) }
    }
    if (wasActive && out.id === hit.sessionId && neighbor && neighbor.kind !== 'artifact') {
      // The neighbour is one of THIS session's browser/workspace/computer tabs: it takes over.
      out = {
        ...out,
        activeBrowserTabId: neighbor.kind === 'browser' ? neighbor.id : null,
        activeWorkspaceRoot: neighbor.kind === 'workspace' ? neighbor.id : null,
        activeComputerTab: neighbor.kind === 'computer',
      }
    }
    return out
  })
  return syncArtifactTabState({ ...state, sessions }, nextTabs, activeNext)
}


function drainPendingToExistingAssistants(s: Session): Session {
  const pending = s.pendingArtifactBinds
  if (!pending?.length) return s
  let messages = [...s.messages]
  let changed = false
  const remaining: NonNullable<Session['pendingArtifactBinds']> = []
  for (const p of pending) {
    if (!p.turnId && !p.runId) { remaining.push(p); continue }
    let targetIdx = -1
    if (p.turnId) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant' && messages[i].turnId === p.turnId) { targetIdx = i; break }
      }
    }
    if (targetIdx < 0 && p.runId) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant' && messages[i].runId === p.runId) { targetIdx = i; break }
      }
    }
    if (targetIdx >= 0) {
      const target = messages[targetIdx]
      const merged = Array.from(new Set([...(target.artifactIds ?? []), ...p.ids]))
      messages[targetIdx] = { ...target, artifactIds: merged }
      changed = true
    } else {
      remaining.push(p)
    }
  }
  if (!changed && remaining.length === pending.length) return s
  return { ...s, messages, pendingArtifactBinds: remaining.length ? remaining : undefined }
}

/**
 * #157 — "main deleted this document": the shared deleted-payload flag.
 *
 * `ArtifactView` and `useArtifactDraft` both reloaded on ANY `artifact:changed` for their id.
 * After a delete that reload fetched nothing, so the stale data/draft stayed on screen and the
 * panel kept painting a document that no longer existed. Both now route the decision through
 * this one helper instead of each testing `payload.deleted` on its own.
 */
export function isArtifactGone(payload: unknown, artifactId: string): boolean {
  const p = payload as { id?: string; artifactId?: string; deleted?: boolean } | null
  if (!p || typeof p !== 'object' || p.deleted !== true) return false
  return (p.artifactId ?? p.id) === artifactId
}

/**
 * #157 — load-time reconciliation. A persisted session keeps whatever cards it was saved with;
 * if the document behind a card no longer resolves on disk (deleted in another window, a crashed
 * delete, a purged data root) that card must not render as an openable card — clicking it opened
 * a panel reading `Artifact not found` and reloading did not help.
 *
 * `artifact:list` is the disk truth. These two helpers are pure so the selfcheck can drive them;
 * `MessageList` issues ONE list call per session (never one per card) and dispatches
 * `artifact/remove` for the difference.
 */

/** Ids present in an `artifact:list` Result (or bare array). `null` = unreadable ⇒ remove NOTHING. */
export function artifactListIds(res: unknown): string[] | null {
  if (Array.isArray(res)) return idsOf(res)
  const r = res as { ok?: boolean; value?: unknown } | null
  if (!r || typeof r !== 'object' || r.ok !== true) return null
  const v = r.value
  if (Array.isArray(v)) return idsOf(v)
  const nested = (v as { artifacts?: unknown } | null)?.artifacts
  if (Array.isArray(nested)) return idsOf(nested)
  // A successful empty result may also arrive as `undefined`/`{}` — that is not "unknown".
  return v === undefined || v === null ? [] : null
}

function idsOf(list: unknown[]): string[] {
  const out: string[] = []
  for (const item of list) {
    const id = (item as { id?: unknown } | null)?.id
    if (typeof id === 'string' && id) out.push(id)
  }
  return out
}

/** Card ids the store has and the disk list does not. */
export function staleArtifactIds(
  stored: { id: string }[],
  listedIds: Iterable<string>,
): string[] {
  const alive = new Set(listedIds)
  return stored.map((a) => a.id).filter((id) => !alive.has(id))
}

/**
 * #157 — the ONE decision behind the `artifact:changed` push.
 *
 * The old listener only had two branches: "id exists ⇒ artifact/update" and "id absent ⇒
 * artifact/append". A delete broadcast carried no marker, so a deleted artifact looked exactly
 * like a meta refresh for a live one and the card survived (a ghost card that persisted across
 * reloads, because the renderer session store is persisted; clicking it opened a panel reading
 * `Artifact not found`).
 *
 * Pure so the selfcheck can drive the shipped decision instead of a re-implementation.
 * Returns `null` for a payload that must not touch the store at all: an unknown/missing id, a
 * malformed payload, or a `deleted` remove for a session/id the store does not know (the
 * reducer is idempotent too — this is the cheap pre-check, not the correctness boundary).
 */
export type ArtifactChangedDecision =
  | { type: 'artifact/update'; sessionId: string; artifactId: string; format?: Artifact['format']; title?: string }
  | { type: 'artifact/append'; sessionId: string; artifactId: string; format?: Artifact['format']; title?: string }
  | { type: 'artifact/remove'; sessionId: string; artifactId: string }

export function artifactEventAction(
  payload: unknown,
  sessions: Pick<Session, 'id' | 'artifacts'>[],
): ArtifactChangedDecision | null {
  const p = payload as {
    id?: string
    artifactId?: string
    sessionId?: string
    deleted?: boolean
    meta?: { format?: Artifact['format']; title?: string }
  } | null
  if (!p || typeof p !== 'object') return null
  const sessionId = p.sessionId
  const artifactId = p.artifactId ?? p.id
  if (!sessionId || !artifactId) return null
  // A remove is decided BEFORE the meta check: the delete payload may carry a minimal meta
  // (or none when the doc could not be re-loaded), and it must never be turned into an update.
  if (p.deleted === true) {
    const s = sessions.find((x) => x.id === sessionId)
    if (!s || !s.artifacts.some((a) => a.id === artifactId)) return null
    return { type: 'artifact/remove', sessionId, artifactId }
  }
  if (!p.meta?.format) return null
  const exists = sessions
    .find((x) => x.id === sessionId)
    ?.artifacts.some((a) => a.id === artifactId)
  return {
    type: exists ? 'artifact/update' : 'artifact/append',
    sessionId,
    artifactId,
    format: p.meta.format,
    ...(p.meta.title ? { title: p.meta.title } : {}),
  }
}

// Reconstruct artifacts-then-browsers-then-workspaces from membership/metadata SoR (legacy mid-run state).
/**
 * The chat panel's combined tab order for ONE session: artifacts then browsers then
 * workspaces when nothing was recorded yet, else the stored order.
 *
 * #192 (lane L3): the artifact entries are FED FROM THE GLOBAL `artifactTabs` (this session's
 * share of them, in global order) — `Session.openedArtifactIds` is not written any more.
 * `workspaceTabOrder` still orders the three kinds; entries naming a tab that is no longer
 * open are dropped, and a global tab this order has never seen (one the Library opened for
 * this session) is appended.
 */
function ensureOrder(s: Session, tabs: ArtifactTab[]): TabEntry[] {
  const artifactIds = tabs.filter((t) => t.sessionId === s.id).map((t) => t.id)
  const stored = s.workspaceTabOrder
  if (stored && stored.length > 0) {
    const kept = stored.filter(
      (e) => e.kind !== 'artifact' || artifactIds.some((id) => id === e.id),
    )
    const missing = artifactIds
      .filter((id) => !kept.some((e) => e.kind === 'artifact' && e.id === id))
      .map((id) => ({ kind: 'artifact' as const, id }))
    // Add computer tab if open
    const withComputer = s.openedComputerBotId
      ? [...kept.filter((e) => e.kind !== 'computer'), { kind: 'computer' as const, id: s.openedComputerBotId }]
      : kept.filter((e) => e.kind !== 'computer')
    return missing.length ? [...withComputer, ...missing] : withComputer
  }
  const browserIds = (s.openedBrowserTabs ?? []).map((t) => t.id)
  const workspaceRoots = Object.keys(s.workspaces ?? {})
  const computerTab = s.openedComputerBotId ? [{ kind: 'computer' as const, id: s.openedComputerBotId }] : []
  return [
    ...artifactIds.map((id) => ({ kind: 'artifact' as const, id })),
    ...computerTab,
    ...browserIds.map((id) => ({ kind: 'browser' as const, id })),
    ...workspaceRoots.map((id) => ({ kind: 'workspace' as const, id })),
  ]
}

/**
 * QA-1026 §6 — the title a REAL history row gets from its first user message.
 *
 * Same shape as `useAgentBridge.sessionRowTitle` / main's `sessionTitleFrom`:
 * collapse whitespace, trim, cap at 60. It exists here because the pending label
 * is no longer baked into `makeSession` (see below), so the "first send gives the
 * row its name" step has to happen on the append that carries that message —
 * otherwise an unsent row would keep the pending label forever in the live list
 * (the index title only reaches the row on the next reload/adopt).
 */
export const MAX_SESSION_ROW_TITLE = 60
export function sessionTitleFromMessage(text: unknown): string {
  if (typeof text !== 'string') return ''
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_ROW_TITLE)
}

/** Wall-clock stamp for a first send that has no text (attachments only) — the
 *  same `YYYYMMDDHHmmss` shape `useAgentBridge.sessionStampTitle` writes, so the
 *  row and the index title agree. */
export function sessionStampFromTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * QA-1026 §6 — a brand-new session carries NO title string.
 *
 * `makeSession` runs on the first render, i.e. BEFORE the plugin locale packs
 * have registered their `hostLocales` overlays, so baking
 * `t(loadSettings().locale, 'nav.newSession')` here froze the zh/en base value
 * (literally `New chat`) into every unsent row and the ja/ko/ru/ar/vi/es/zh-hant
 * UI never recovered. The pending label is resolved at RENDER time instead:
 * `resolveSessionTitle()` in layout/LeftSidebar.tsx, where the overlays are
 * guaranteed to be registered. Real history rows are unaffected:
 * their title is written by the send/rename/adopt paths as before.
 *
 * `task.defaultTitle` (「新任务」) is the retired wording the old comment here
 * mentioned; it is never written by this path — an empty title is what tells the
 * sidebar (and `useAgentBridge`'s default-title match) that this row is unsent.
 */
/** Exported so `state/sessionTitleLocale.selfcheck.mjs` drives the REAL factory
 *  (the pending label must stay un-baked) instead of a replica. */
export const makeSession = (id?: string, modelOverride?: ModelOverride | null, botId?: string): Session => ({
  id: id ?? newSessionId(),
  title: '',
  // #249 — 归属写在行上；`default` 不写（缺字段 = default，老缓存字节不变）。
  ...(botId && botId !== DEFAULT_BOT_ID ? { botId } : {}),
  createdAt: Date.now(),
  updatedAt: Date.now(),
  modelOverride: modelOverride ?? null,
  permissionMode: { approvals: 'auto' }, // default mode: 自动 (smart-gate auto approval)
  mounts: {},
  draftAttachments: [],
  draftText: '',
  messages: [],
  artifacts: []
})

const defaultState: SessionsStore = {
  version: 1,
  activeSessionId: null,
  activeBotId: DEFAULT_BOT_ID,
  sessions: [],
  // #192 (lane L3): the global artifact tab strip. Empty until a card or a Library row opens one.
  artifactTabs: [],
  activeArtifactTabId: null,
}

/**
 * 主 chat 行（Fatiao）。除了标题是产品写死的（zh/en 都叫 `Fatiao`，见 §0.1），其余
 * 默认字段与普通会话新建时一致：权限走 `makeSession` 的 auto 默认，正文/成果为空。
 * id 固定 ⇒ 它的上下文永久累积（Muse 式），是开机唯一会落上的会话。
 */
const makeMainChatRow = (botId: string = DEFAULT_BOT_ID): Session => {
  const base = makeSession(mainChatId(botId), null, botId)
  const savedPerm = loadSettings().lastPermissionMode
  return {
    ...base,
    title: MAIN_CHAT_TITLE,
    ...(savedPerm ? { permissionMode: migratePermissionMode(savedPerm) } : {}),
  }
}

/**
 * 开机状态（spec §3 A2）。两条语义换掉了旧的「开机落 hero、只清选中」：
 *  · 永远有一个 `MAIN_CHAT_ID` 行（空存储就新建；旧缓存没有就插到最前）；
 *  · `activeSessionId` 永远 = `MAIN_CHAT_ID` —— 这保留了「不恢复上次打开的会话」那层
 *    意思：重启后回到的不是上次那个 chat，而是主 chat。
 * Exported so `state/mainChatBoot.selfcheck.mjs` drives the REAL boot path.
 */
export function createInitialState(): SessionsStore {
  const loaded = loadSessions() as LoadedSessions | null
  // #249 — 开机落在 activeBotId 的主 chat（缺字段 = default，与 #248 之前完全一致）。
  const bootBotId =
    loaded && typeof (loaded as { activeBotId?: unknown }).activeBotId === 'string'
      ? ((loaded as { activeBotId: string }).activeBotId || DEFAULT_BOT_ID)
      : DEFAULT_BOT_ID
  const bootMainId = mainChatId(bootBotId)
  if (!loaded) {
    return { ...defaultState, activeBotId: bootBotId, activeSessionId: bootMainId, sessions: [makeMainChatRow(bootBotId)] }
  }
  // #192 (lane L3): the persisted global tab pair is validated at the read seam, exactly
  // like the draft side table — a hand-edited/legacy payload cannot inject a tab. A
  // pre-#192 payload has neither key and simply boots with an empty strip.
  const bootTabs = normalizeArtifactTabs(loaded.artifactTabs, loaded.activeArtifactTabId)
  // QA-1026 §9: the main chat row usually has no disk identity on a fresh data
  // root, so `sessions[]` cannot carry its draft (§1 keeps such rows out of the
  // payload). The draft side table does. Lift it out of the loaded store — it is
  // not session data and must not ride along in the reducer state — and re-seed
  // ONLY the main chat row with it. Every other id is left untouched: those rows
  // persist their own `draftText` behind a folder. A draft id with no row is
  // never turned into a row (that would resurrect a deleted session).
  //
  // QA-1026 lane G: the draft the user was actually sitting in is not always
  // `main`. Clicking `+` selects a brand-new never-sent placeholder, whose draft
  // also has no row to ride in (the same §1 guard) — it landed in `_drafts[<uuid>]`
  // and boot only ever read `_drafts.main`, so a reload emptied that composer.
  // `_draftActive` now names that one id. Boot still lands on the main chat (§3
  // A2), so the orphan draft is adopted THERE (the view the reload actually
  // shows) instead of being lost; the id never becomes a row.
  const mainChatDraft = loaded._drafts?.[bootMainId]
  const activeDraftId = loaded._draftActive
  const orphanId =
    activeDraftId && !isMainChat(activeDraftId) && !loaded.sessions.some((s) => s.id === activeDraftId)
      ? activeDraftId
      : undefined
  const orphanDraft = orphanId ? loaded._drafts?.[orphanId] : undefined
  // QA-1027 L2b — precedence is `_draftActive`, not the main chat.
  // The marker names the draft the user was LOOKING AT when the payload was
  // written; boot lands on the main chat (design, §7-14), so the only composer
  // there must show THAT text or the reload deletes what was on screen. The
  // losing entry is not dropped: `carryDrafts` hands the whole table to storage,
  // which merges it back on every write, so the copy this boot cannot show stays
  // in `_drafts` (and `_draftActive` keeps naming the adopted one, so the next
  // reload adopts it again instead of flip-flopping).
  const bootDraft = orphanDraft || mainChatDraft
  const adoptedDraftId = orphanDraft ? orphanId : mainChatDraft ? bootMainId : undefined
  carryDrafts(loaded._drafts, adoptedDraftId)
  // `loaded` is a freshly parsed object owned by this call. Drop the side tables
  // before they are spread into the boot state: they are not session data and
  // must not ride along in the reducer state.
  delete loaded._drafts
  delete loaded._draftActive
  const sessions = dedupeSessionRows(loaded.sessions).map((s) => {
    return drainPendingToExistingAssistants({
      ...s,
      permissionMode: migratePermissionMode(s.permissionMode),
      ...(s.id === bootMainId && bootDraft ? { draftText: bootDraft } : {}),
    })
  })
  // 老缓存里没有主 chat 行（升级前的存储）⇒ 补一条插到最前；已有就原样保留，
  // 它承载的正是那份永久累积的上下文，绝不重复插入。
  const hasMain = sessions.some((s) => s.id === bootMainId)
  const withMain = hasMain
    ? sessions
    : [bootDraft ? { ...makeMainChatRow(bootBotId), draftText: bootDraft } : makeMainChatRow(bootBotId), ...sessions]
  const bootedState = {
    ...loaded,
    activeBotId: bootBotId,
    activeSessionId: bootMainId,
    sessions: withMain,
    artifactTabs: bootTabs.tabs,
    activeArtifactTabId: bootTabs.activeArtifactTabId,
  }
  // #192 (lane L3): re-derive the deprecated per-session mirror from the restored pair —
  // `layout/AppShell.tsx` reads `store.activeArtifactTabId ?? activeSession?.activeArtifactId`,
  // and a persisted row never carries the mirror (storage strips it, `draftPersist` pins that).
  // A store that lost its active tab (the owner row is gone, the id is not in the list) therefore
  // boots with nothing showing rather than a stale selection.
  return syncArtifactTabState(bootedState, bootTabs.tabs, bootTabs.activeArtifactTabId)
}

/** Exported so `state/artifactRemove.selfcheck.mjs` can drive the REAL reducer
 *  (`artifact/remove` tab/neighbour semantics) instead of a re-implementation. */
export function reducer(state: SessionsStore, action: SessionAction): SessionsStore {
  switch (action.type) {
    case 'session/create': {
      // Same-id creates race: a `session:changed` / `artifact:changed` self-heal
      // create and the authoritative create from NewTaskPage.handleAttach can both
      // land for one draft. Inserting again rendered 2-3 identical history rows
      // keyed by the same id (issue #6) and the duplicates were persisted. The id
      // is the identity: re-activating is allowed, re-inserting is not.
      const existing = state.sessions.find((x) => x.id === action.sessionId)
      if (existing) {
        if (action.activate === false) return state
        return { ...state, activeSessionId: existing.id }
      }
      const s = makeSession(action.sessionId, action.modelOverride, action.botId ?? state.activeBotId)
      // A background create (session:changed broadcast / artifact self-heal)
      // must not steal focus: keep the current active session untouched
      // （开机后选中永远是主 chat，绝不能被后台广播抢走）。
      const activeSessionId = action.activate === false ? state.activeSessionId : s.id
      return { ...state, activeSessionId, sessions: [s, ...state.sessions] }
    }
    case 'session/select':
      // #192 (lane L3): selecting a session must NOT touch the artifact tab strip — the tabs
      // are global and survive the switch (that is the feature). Nothing is cleared here.
      return { ...state, activeSessionId: action.sessionId }
    case 'session/setActiveBot': {
      // #249 — switching bots is switching CONTEXT: land on that bot's own main
      // chat (creating its row if this renderer has never seen it) and let
      // `sidebarRows` show only that bot from now on.
      const botId = action.botId || DEFAULT_BOT_ID
      const mainId = mainChatId(botId)
      const hasMain = state.sessions.some((s) => s.id === mainId)
      return {
        ...state,
        activeBotId: botId,
        activeSessionId: mainId,
        sessions: hasMain ? state.sessions : [makeMainChatRow(botId), ...state.sessions],
      }
    }
    case 'session/open': {
      const now = Date.now()
      const idx = state.sessions.findIndex((s) => s.id === action.sessionId)
      // `activate: false` (boot adopt of background/plugin runs) must not steal
      // the active session：开机落在主 chat，后台跑的任务只是进历史列表。
      const activate = action.activate !== false
      if (idx >= 0) {
        return {
          ...state,
          activeSessionId: activate ? action.sessionId : state.activeSessionId,
          sessions: state.sessions.map((s) => {
            if (s.id !== action.sessionId) return s
            let out: Session = {
              ...s,
              // updatedAt is deliberately NOT bumped here: opening (or
              // rehydrating) a session is not activity. The sidebar shows
              // updatedAt, so bumping it rewrote every history row to "now"
              // the moment it was clicked.
              ...(action.title !== undefined ? { title: action.title } : {}),
              ...(action.projectPath !== undefined ? { projectPath: action.projectPath } : {}),
              ...(action.firstMessageAt !== undefined ? { firstMessageAt: action.firstMessageAt } : {}),
              ...(action.messages !== undefined ? { messages: action.messages } : {}),
              ...(action.artifacts !== undefined ? { artifacts: action.artifacts } : {}),
              ...(action.botId !== undefined ? { botId: action.botId } : {}),
            }
            out = drainPendingToExistingAssistants(out)
            return out
          }),
        }
      }
      const created = makeSession(action.sessionId, null, action.botId ?? botIdFromMainChatId(action.sessionId) ?? undefined)
      if (action.title !== undefined) created.title = action.title
      if (action.projectPath !== undefined) created.projectPath = action.projectPath
      if (action.firstMessageAt !== undefined) created.firstMessageAt = action.firstMessageAt
      if (action.messages !== undefined) created.messages = action.messages
      if (action.artifacts !== undefined) created.artifacts = action.artifacts
      created.updatedAt = now
      // Adopt: the index owns the real first-message time (display + sort key).
      // Without it the sidebar showed the restart time / folder digits.
      if (typeof action.createdAt === 'number') {
        created.createdAt = action.createdAt
        created.updatedAt = action.createdAt
      }
      return {
        ...state,
        activeSessionId: activate ? created.id : state.activeSessionId,
        sessions: [created, ...state.sessions],
      }
    }
    case 'session/delete': {
      // 主 chat 不可删除（spec §0.2 / §3 A3）：命中 MAIN_CHAT_ID 原样返回同一个 state
      // 引用 —— 列表不动、选中不动，也不给「删完自动挑一条」的机会。
      if (isMainChat(action.sessionId)) return state
      const filtered = state.sessions.filter((s) => s.id !== action.sessionId)
      let nextActive = state.activeSessionId
      if (state.activeSessionId === action.sessionId) {
        // Prefer normal tasks belonging to the SAME bot; never auto-activate
        // automation/plugin background sessions on delete, and never jump
        // into another bot's session (its sidebar context would flip).
        const botOf = (s: Session): string =>
          s.botId ?? botIdFromMainChatId(s.id) ?? state.activeBotId ?? DEFAULT_BOT_ID
        const deletedBotId =
          botIdFromMainChatId(action.sessionId) ??
          state.sessions.find((s) => s.id === action.sessionId)?.botId ??
          state.activeBotId ??
          DEFAULT_BOT_ID
        const sameBotMainId = mainChatId(deletedBotId)
        nextActive =
          filtered.find((s) => !isBackgroundSessionId(s.id) && botOf(s) === deletedBotId)?.id ??
          (filtered.some((s) => s.id === sameBotMainId) ? sameBotMainId : null)
      }
      // #192 (lane L3): deleting a session closes ONLY the tabs that session owns. The
      // artifacts themselves survive (issue #192 §0.4 — the Library still lists them), so a
      // tab opened from the Library for some other session is untouched. When the deleted
      // session owned the tab that was SHOWING, the global strip's neighbour takes over.
      const tabs = artifactTabsOf(state)
      const keptTabs = tabs.filter((t) => t.sessionId !== action.sessionId)
      if (keptTabs.length === tabs.length) {
        return { ...state, activeSessionId: nextActive, sessions: filtered }
      }
      let active = state.activeArtifactTabId ?? null
      if (active && !keptTabs.some((t) => t.id === active)) {
        const neighbor = neighborAfterRemove(
          tabs.map((t) => ({ kind: 'artifact' as const, id: t.id })),
          'artifact',
          active,
        )
        active = neighbor && neighbor.kind === 'artifact' && keptTabs.some((t) => t.id === neighbor.id) ? neighbor.id : null
      }
      return syncArtifactTabState({ ...state, activeSessionId: nextActive, sessions: filtered }, keptTabs, active)
    }
    case 'message/append': {
      const now = Date.now()
      const m = action.message
      // Semantic dedupe: ask_user_question HITL trace rows are idempotent by
      // (toolRequestId). Do NOT dedupe ordinary messages/tools. Keep the first
      // complete row; merge only missing fields from a later (replay) copy.
      if (m.toolName === 'ask_user_question' && m.toolRequestId) {
        const sess = state.sessions.find((s) => s.id === action.sessionId)
        const existing = sess?.messages.find(
          (x) => x.toolName === 'ask_user_question' && x.toolRequestId === m.toolRequestId,
        )
        if (existing) {
          const merged: Message = { ...existing }
          let changed = false
          if (merged.content === undefined && m.content !== undefined) { merged.content = m.content; changed = true }
          if (merged.toolQuestion === undefined && m.toolQuestion !== undefined) { merged.toolQuestion = m.toolQuestion; changed = true }
          if (merged.toolValue === undefined && m.toolValue !== undefined) { merged.toolValue = m.toolValue; changed = true }
          if (merged.toolOk === undefined && m.toolOk !== undefined) { merged.toolOk = m.toolOk; changed = true }
          if (merged.toolRunning === undefined && m.toolRunning !== undefined) { merged.toolRunning = m.toolRunning; changed = true }
          if (merged.runId === undefined && m.runId !== undefined) { merged.runId = m.runId; changed = true }
          if (merged.turnId === undefined && m.turnId !== undefined) { merged.turnId = m.turnId; changed = true }
          if (!changed) return state
          return {
            ...state,
            sessions: state.sessions.map((s) =>
              s.id === action.sessionId
                ? {
                    ...s,
                    updatedAt: action.silent ? s.updatedAt : now,
                    messages: s.messages.map((x) => (x.id === existing.id ? merged : x)),
                  }
                : s,
            ),
          }
        }
      }
      // Pending artifact drain: only for assistant role. Exact turnId when pending has it else runId.
      if (m.role === 'assistant') {
        return {
          ...state,
          sessions: state.sessions.map((s) => {
            if (s.id !== action.sessionId) return s
            const pending = s.pendingArtifactBinds
            if (!pending?.length) {
              return { ...s, updatedAt: action.silent ? s.updatedAt : now, messages: [...s.messages, action.message] }
            }
            let msg = { ...action.message }
            const remaining: NonNullable<Session['pendingArtifactBinds']> = []
            for (const p of pending) {
              let isMatch = false
              if (p.turnId && p.turnId === msg.turnId) isMatch = true
              else if (p.runId && p.runId === msg.runId) isMatch = true
              if (isMatch) {
                const ids = msg.artifactIds ?? []
                const merged = Array.from(new Set([...ids, ...p.ids]))
                msg = { ...msg, artifactIds: merged }
              } else {
                remaining.push(p)
              }
            }
            const nextMsgs = [...s.messages, msg]
            if (remaining.length === pending.length) {
              return { ...s, updatedAt: action.silent ? s.updatedAt : now, messages: nextMsgs }
            }
            return {
              ...s,
              updatedAt: action.silent ? s.updatedAt : now,
              messages: nextMsgs,
              pendingArtifactBinds: remaining.length ? remaining : undefined,
            }
          }),
        }
      }
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          // QA-1026 §6: `makeSession` no longer bakes a title, so the FIRST user
          // message is what names the row (same normalisation as the sidebar row /
          // the index title). Without this an unsent row would keep the pending
          // label until the next reload re-adopted the on-disk title. A row that
          // already has a title (persisted / renamed / adopted) is never touched.
          const firstSendTitle =
            s.title === '' && m.role === 'user'
              ? sessionTitleFromMessage(m.content) || (m.attachments?.length ? sessionStampFromTime(now) : '')
              : ''
          const appended = [...s.messages, action.message]
          const nextMessages =
            m.role === 'user' && m.attachments?.length
              ? stripUserAttachmentIdsFromAssistants(appended, m.attachments)
              : appended
          return {
            ...s,
            ...(firstSendTitle ? { title: firstSendTitle } : {}),
            updatedAt: action.silent ? s.updatedAt : now,
            messages: nextMessages,
          }
        }),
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
      if (action.annotations !== undefined) patch.annotations = action.annotations ?? undefined
      if (action.reactions !== undefined) patch.reactions = action.reactions ?? undefined
      if (action.toolOk !== undefined) patch.toolOk = action.toolOk
      if (action.toolRunning !== undefined) patch.toolRunning = action.toolRunning
      if (action.toolValue !== undefined) patch.toolValue = action.toolValue
      if (action.turnId !== undefined) patch.turnId = action.turnId
      // Backfill from the producer's user_message: the optimistic row exists
      // before the upload resolves, so this is the only place its file cards
      // can appear. Never shrink an existing list.
      if (action.attachments !== undefined && action.attachments.length > 0) patch.attachments = action.attachments
      if (action.toolRequestId !== undefined) patch.toolRequestId = action.toolRequestId
      if (action.deltaSeq !== undefined) patch.deltaSeq = action.deltaSeq
      // Slice 3: the real `user_message` event upgrades an optimistic promote row
      // by clearing its pending marker. Omitted by every other caller ⇒ untouched.
      if (action.steeringPending !== undefined) patch.steeringPending = action.steeringPending
      if (Object.keys(patch).length === 0 && !action.moveToEnd) return state
      // Promote relocation (display semantics): an optimistic row appended during
      // the spinner phase sits BEFORE the assistant stream that answered the
      // prior turn; once the real user_message upgrades it, move it to the array
      // tail so the still-streaming inner-loop output stays ABOVE it and the
      // post-promote output appears below. Multiple promotes keep click order:
      // already-upgraded steering rows (cleared marker, steering:true) keep their
      // relative order ahead of the row being moved.
      if (action.moveToEnd) {
        return {
          ...state,
          sessions: state.sessions.map((s) => {
            if (s.id !== action.sessionId) return s
            const idx = s.messages.findIndex((m) => m.id === action.messageId)
            if (idx < 0) return s
            const row = { ...s.messages[idx], ...patch }
            const rest = [...s.messages.slice(0, idx), ...s.messages.slice(idx + 1)]
            const relocated = [...rest, row]
            const relocatedMessages =
              row.role === 'user' && row.attachments?.length
                ? stripUserAttachmentIdsFromAssistants(relocated, row.attachments)
                : relocated
            let updated = {
              ...s,
              updatedAt: action.silent ? s.updatedAt : now,
              messages: relocatedMessages,
            }
            if (updated.pendingArtifactBinds?.length) {
              updated = drainPendingToExistingAssistants(updated)
            }
            return updated
          }),
        }
      }
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          const patched = s.messages.map((m) => (m.id === action.messageId ? { ...m, ...patch } : m))
          const target = patched.find((m) => m.id === action.messageId)
          const healed =
            target?.role === 'user' && target.attachments?.length
              ? stripUserAttachmentIdsFromAssistants(patched, target.attachments)
              : patched
          let updated = {
            ...s,
            updatedAt: action.silent ? s.updatedAt : now,
            messages: healed,
          }
          if (updated.pendingArtifactBinds?.length) {
            updated = drainPendingToExistingAssistants(updated)
          }
          return updated
        }),
      }
    }
    case 'message/toolFinalize': {
      // Zero-loss guard: only update when a matching running row exists.
      // Exact identity first (Slice 1B): a non-empty toolCallId matches ONLY the
      // running row carrying that exact id — a same-name sibling row is never
      // finalized, and an unknown/absent row is a strict no-op. Without an id,
      // keep the legacy (toolName, runId, turnId) match with its narrow
      // toolName + running fallback when the event carries no markers.
      //
      // The id is OPAQUE and compared verbatim — never trimmed, normalized,
      // hashed or synthesized. It is the same string the producer shipped
      // (see toolCallIdOf in useAgentBridge.ts), so trimming here would
      // rewrite identity end-to-end: a padded id could fail to close its own
      // row, and two ids differing only by whitespace would collapse onto one.
      // Only an empty / missing / non-string id is ID-less (legacy fallback).
      //
      // Slice 1B-2: an id-bearing end is additionally scoped by the run/turn
      // markers it SUPPLIES. Producer id uniqueness is only (sessionId, runId),
      // so the same opaque id may legitimately recur across runs/turns — an end
      // carrying runId/turnId must therefore close the row in THAT run/turn and
      // never a same-id row from another run. A supplied marker is required to
      // EQUAL the row's marker (never to be absent): an old/mixed event whose
      // row or event lacks markers still finalizes by exact id alone.
      const now = Date.now()
      const callId =
        typeof action.toolCallId === 'string' && action.toolCallId.length > 0
          ? action.toolCallId
          : ''
      const hasMarkers = action.runId !== undefined || action.turnId !== undefined
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== action.sessionId) return s
          let matched = false
          const messages = s.messages.map((m) => {
            if (
              matched ||
              m.role !== 'tool-call' ||
              !m.toolRunning ||
              m.toolName !== action.toolName
            ) {
              return m
            }
            if (callId) {
              // Exact identity + supplied run/turn scope: id-bearing end may
              // only close its own row inside the run/turn it names.
              if (m.toolCallId !== callId) return m
              if (action.runId !== undefined && action.runId !== m.runId) return m
              if (action.turnId !== undefined && action.turnId !== m.turnId) return m
            } else if (hasMarkers) {
              if (action.runId !== undefined && action.runId !== m.runId) return m
              if (action.turnId !== undefined && action.turnId !== m.turnId) return m
            }
            matched = true
            return {
              ...m,
              toolRunning: false,
              toolOk: action.toolOk,
              toolValue: action.toolValue,
              // #318 — keep the measured tool duration on the finalized row.
              // Dropping it here meant the rail showed no elapsed time after a
              // reload/completion, even though tool_start captured `toolStartedAt`.
              durationMs: action.durationMs ?? m.durationMs,
              // N2: failed rows carry the reason so the collapsed line shows it.
              ...(action.content ? { content: action.content } : {})
            }
          })
          if (!matched) return s
          return { ...s, updatedAt: action.silent ? s.updatedAt : now, messages }
        })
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
    case 'message/removePending': {
      // Guarded optimistic-rollback: only a row STILL marked steeringPending is
      // removed, so a failed promote ack can never delete a real user row or one
      // already upgraded by the pi `user_message` event (race: the event may land
      // before the ack resolves). Exact state no-op when nothing matches.
      let removed = false
      const sessions = state.sessions.map((s) => {
        if (s.id !== action.sessionId) return s
        const idx = s.messages.findIndex(
          (m) => m.id === action.messageId && m.steeringPending === true,
        )
        if (idx < 0) return s
        removed = true
        return {
          ...s,
          messages: [...s.messages.slice(0, idx), ...s.messages.slice(idx + 1)],
        }
      })
      if (!removed) return state
      return { ...state, sessions }
    }
    case 'artifact/append': {
      const a = action.artifact
      const { messageId: msgId, runId } = action
      // A: missing-container self-heal — renderer localStorage is the single
      // source of truth for the session list (main index is filesystem truth
      // but never pushed as full sync). An append whose sessionId has no
      // renderer container would otherwise silently vanish (sessions.map hits
      // no s.id === sid → state unchanged → not persisted → card black hole).
      // Auto-create a stub container here so the card is durably stored.
      // ponytail: safe only because renderer owns session list authority;
      // upgrade to main↔renderer unified source if session lifecycle is unified.
      const hasSession = state.sessions.some((s) => s.id === a.sessionId)
      if (!hasSession) {
        console.warn('[artifact/append] missing session container, creating stub', a.sessionId, a.id)
        const stub = makeSession(a.sessionId)
        // Dedupe already handled — new container has no artifacts yet, so just append.
        const now = Date.now()
        const stubPending =
          action.turnId || runId
            ? [{ ids: [a.id], ...(action.turnId ? { turnId: action.turnId } : {}), ...(runId ? { runId } : {}) }]
            : undefined
        return {
          ...state,
          activeSessionId: state.activeSessionId ?? stub.id,
          sessions: [
            { ...stub, updatedAt: action.silent ? stub.updatedAt : now, artifacts: [a], ...(stubPending ? { pendingArtifactBinds: stubPending } : {}) },
            ...state.sessions,
          ],
        }
      }
      const nextSessions = state.sessions.map((s) => {
        if (s.id !== a.sessionId) return s
        const isDuplicate = s.artifacts.some((x) => x.id === a.id)
        const now = Date.now()
        let targetMsgId: string | undefined
        const isUnscopedUpload = !msgId && !action.turnId && !runId && isUserUploadArtifact(a)
        const matchesAttachment = (att: { name: string }, title: string) =>
          att.name === title || att.name.replace(/\.[^.]+$/, '') === title
        if (msgId) {
          const hasTarget = s.messages.some((m) => m.role === 'assistant' && m.id === msgId)
          if (hasTarget) targetMsgId = msgId
          else if (action.turnId) targetMsgId = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.turnId === action.turnId)?.id
          if (!targetMsgId && runId) targetMsgId = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.runId === runId)?.id
        } else {
          if (action.turnId) targetMsgId = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.turnId === action.turnId)?.id
          if (!targetMsgId && runId) targetMsgId = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.runId === runId)?.id
          // Check if ANY message already has this artifact attached — don't fall through
          const alreadyAttached = s.messages.some((m) =>
            m.attachments?.some((att) => att.artifactId === a.id),
          )
          if (!alreadyAttached && !targetMsgId && a.title) {
            const userMessage = [...s.messages].reverse().find((m) =>
              m.role === 'user' && m.attachments?.some((attachment) => matchesAttachment(attachment, a.title)),
            )
            if (userMessage) targetMsgId = userMessage.id
          }
          // Host-created artifacts without a matching uploaded attachment belong
          // to latest assistant message so MessageList renders their cards. An
          // unscoped upload artifact is the user bubble's card: never fall
          // through to an assistant message just because no attachment row has
          // linked it yet (live channel inbound emits artifact:changed before
          // user_message).
          if (!isUnscopedUpload) {
            if (!alreadyAttached && !targetMsgId) targetMsgId = [...s.messages].reverse().find((m) => m.role === 'assistant')?.id
            if (!alreadyAttached && !targetMsgId) targetMsgId = [...s.messages].reverse().find((m) => m.role === 'user')?.id
          }
        }
        let nextMessages = s.messages
        let didBind = false
        if (targetMsgId) {
          didBind = true
          nextMessages = s.messages.map((m) => {
            if (m.id !== targetMsgId) return m
            if (m.role === 'user' && a.title && m.attachments?.some((attachment) => matchesAttachment(attachment, a.title))) {
              return {
                ...m,
                attachments: m.attachments.map((attachment) =>
                  matchesAttachment(attachment, a.title) ? { ...attachment, artifactId: a.id } : attachment,
                ),
              }
            }
            const mids = m.artifactIds ?? []
            return mids.includes(a.id) ? m : { ...m, artifactIds: [...mids, a.id] }
          })
        }
        let nextPending = s.pendingArtifactBinds
        let didStash = false
        if (!targetMsgId && !action.turnId && !runId) {
          // Off-run create (renderer artifactCreate / plugin card with no run
          // context). Without a run/turn key there is nothing for the pending
          // drain to match, so the artifact stayed in the store unseen: the
          // chat showed no card and a reload could not heal it either (the
          // heuristic only runs on transcript load and needs a timestamped
          // assistant row). Bind to the newest assistant row instead — that is
          // the row a user reads the delivery in. Unscoped upload artifacts are
          // the exception: they stay on the user side (stored in s.artifacts)
          // and must never be bound onto an assistant message.
          if (!isUnscopedUpload) {
            targetMsgId = [...s.messages].reverse().find((m) => m.role === 'assistant')?.id
            if (targetMsgId) {
              didBind = true
              nextMessages = s.messages.map((m) => {
                if (m.id !== targetMsgId) return m
                const mids = m.artifactIds ?? []
                return mids.includes(a.id) ? m : { ...m, artifactIds: [...mids, a.id] }
              })
            }
          }
        }
        if (!targetMsgId && (action.turnId || runId)) {
          const key = action.turnId ? { turnId: action.turnId, runId } : { runId }
          const binds = [...(s.pendingArtifactBinds ?? [])]
          const idx = binds.findIndex((b) => {
            if (key.turnId) return b.turnId === key.turnId
            return !b.turnId && b.runId === key.runId
          })
          if (idx !== -1) {
            const entry = binds[idx]
            if (!entry.ids.includes(a.id)) { binds[idx] = { ...entry, ids: [...entry.ids, a.id] }; nextPending = binds }
            didStash = true
          } else {
            binds.push({ ids: [a.id], ...(key.turnId ? { turnId: key.turnId } : {}), ...(key.runId ? { runId: key.runId } : {}) }); nextPending = binds
            didStash = true
          }
        }
        if (isDuplicate && !didBind && !didStash) {
          console.warn('[artifact/append] deduped duplicate artifact', a.sessionId, a.id)
          return s
        }
        const mergedSession = mergeArtifactIntoSessions([s], a.sessionId, a)[0]
        const nextArtifacts = mergedSession.artifacts
        const updatedAt = isDuplicate && !didBind && !didStash ? s.updatedAt : action.silent ? s.updatedAt : now
        // no-op guard: duplicate with no bind/stash already returned; otherwise if nothing changed, keep ref
        if (isDuplicate && nextMessages === s.messages && nextPending === s.pendingArtifactBinds) {
          // artifacts unchanged as well, but updatedAt may have changed; if silent, keep ref
          if (updatedAt === s.updatedAt) return s
        }
        return { ...s, updatedAt, artifacts: nextArtifacts, messages: nextMessages, ...(nextPending !== s.pendingArtifactBinds ? { pendingArtifactBinds: nextPending?.length ? nextPending : undefined } : {}) }
      })
      return { ...state, sessions: nextSessions }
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
                        ...(action.format !== undefined ? { format: action.format } : {}),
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
    case 'ui/selectArtifact': {
      // #192 (lane L3): the tab lives in the GLOBAL strip; `action.sessionId` is its OWNER
      // (label + editor prop), NOT the session to switch to. Opening from the Library
      // therefore does not move the user's session.
      const tabs = openArtifactTab(artifactTabsOf(state), {
        id: action.artifactId,
        sessionId: action.sessionId,
      })
      // Whichever row must yield its view: the tab's OWNER (its own browser/workspace tab gives
      // way to its own artifact tab — the unchanged chat contract) AND the session that is ON
      // SCREEN. Without the second half, clicking a Library row for another chat would open the
      // tab but keep showing that chat's browser tab, i.e. the click would look dead.
      const onViewSessionId = state.activeSessionId
      const sessions = state.sessions.map((s) => {
        const isOwner = s.id === action.sessionId
        if (!isOwner && s.id !== onViewSessionId) return s
        const order = isOwner
          ? appendTab(ensureOrder(s, tabs), { kind: 'artifact', id: action.artifactId })
          : s.workspaceTabOrder
        const same =
          s.workspaceTabOrder === order ||
          (!!order &&
            (s.workspaceTabOrder ?? []).length === order.length &&
            (s.workspaceTabOrder ?? []).every((e, i) => e.kind === order[i].kind && e.id === order[i].id))
        if (same && !s.activeBrowserTabId && !s.activeWorkspaceRoot && !s.activeComputerTab) return s
        return {
          ...s,
          ...(same || !order ? {} : { workspaceTabOrder: order }),
          activeBrowserTabId: null,
          activeWorkspaceRoot: null,
          activeComputerTab: false,
        }
      })
      const withOrder = sessions === state.sessions ? state : { ...state, sessions }
      return syncArtifactTabState(withOrder, tabs, action.artifactId)
    }
    case 'ui/openBrowserTab': {
      const tabs = artifactTabsOf(state)
      // Cross-session "steal": a browser tab id is unique per window, so a second session
      // opening it takes it away from the first (unchanged contract).
      let next = state
      for (const row of state.sessions) {
        if (row.id === action.sessionId) continue
        if (!(row.openedBrowserTabs ?? []).some((t) => t.id === action.tab.id)) continue
        next = mapSession(next, row.id, (s) => {
          const remaining = (s.openedBrowserTabs ?? []).filter((t) => t.id !== action.tab.id)
          return {
            ...s,
            openedBrowserTabs: remaining,
            workspaceTabOrder: removeTab(ensureOrder(s, tabs), 'browser', action.tab.id),
            activeBrowserTabId:
              s.activeBrowserTabId === action.tab.id ? remaining[0]?.id ?? null : s.activeBrowserTabId,
          }
        })
      }
      const opened = mapSession(next, action.sessionId, (s) => {
        const list = s.openedBrowserTabs ?? []
        const existingIdx = list.findIndex((t) => t.id === action.tab.id)
        // Multi-tab support: update existing or append new (do NOT replace all browser tabs!)
        if (existingIdx >= 0) {
          // Update existing tab's title/url
          const updatedList = [...list]
          updatedList[existingIdx] = { ...updatedList[existingIdx], title: action.tab.title || updatedList[existingIdx].title, url: action.tab.url || updatedList[existingIdx].url }
          return {
            ...s,
            openedBrowserTabs: updatedList,
            activeBrowserTabId: action.tab.id,
            activeWorkspaceRoot: null,
            activeComputerTab: false,
            workspaceTabOrder: appendTab(ensureOrder(s, tabs), { kind: 'browser', id: action.tab.id }),
          }
        }
        // Append new tab (multi-tab up to 8 enforced in OutputPanel)
        return {
          ...s,
          openedBrowserTabs: [...list, action.tab],
          activeBrowserTabId: action.tab.id,
          activeWorkspaceRoot: null,
          activeComputerTab: false,
          workspaceTabOrder: appendTab(ensureOrder(s, tabs), { kind: 'browser', id: action.tab.id }),
        }
      })
      // A browser tab takes over THIS session's view ⇒ an artifact tab it owns stops showing.
      // A tab owned by another session is untouched: the global strip is not this session's.
      return setArtifactActivation(opened, action.sessionId, null)
    }
    case 'ui/selectBrowserTab': {
      const selected = mapSession(state, action.sessionId, (s) => {
        const tabs = s.openedBrowserTabs ?? []
        if (!tabs.some((t) => t.id === action.tabId)) return s
        return { ...s, activeBrowserTabId: action.tabId, activeWorkspaceRoot: null, activeComputerTab: false }
      })
      return setArtifactActivation(selected, action.sessionId, null)
    }
    case 'ui/closeBrowserTab': {
      const tabs = artifactTabsOf(state)
      let neighbor: TabEntry | null = null
      let wasActive = false
      const closed = mapSession(state, action.sessionId, (s) => {
        const list = s.openedBrowserTabs ?? []
        const idx = list.findIndex((t) => t.id === action.tabId)
        if (idx < 0) return s
        const remaining = list.filter((t) => t.id !== action.tabId)
        const before = ensureOrder(s, tabs)
        wasActive = !!(s.activeBrowserTabId === action.tabId); neighbor = s.activeBrowserTabId === action.tabId ? neighborAfterRemove(before, 'browser', action.tabId) : null
        const order = removeTab(before, 'browser', action.tabId)
        let activeBrowserTabId = s.activeBrowserTabId
        let activeWorkspaceRoot = s.activeWorkspaceRoot
        let activeComputerTab = s.activeComputerTab
        if (s.activeBrowserTabId === action.tabId) {
          if (neighbor && neighbor.kind === 'browser') {
            activeBrowserTabId = neighbor.id
            activeComputerTab = false
          } else if (neighbor && neighbor.kind === 'workspace') {
            activeBrowserTabId = null
            activeWorkspaceRoot = neighbor.id
            activeComputerTab = false
          } else if (neighbor && neighbor.kind === 'computer') {
            activeBrowserTabId = null
            activeWorkspaceRoot = null
            activeComputerTab = true
          } else {
            activeBrowserTabId = null
            if (!neighbor || neighbor.kind !== 'artifact') activeWorkspaceRoot = null
            activeComputerTab = false
          }
        }
        return { ...s, openedBrowserTabs: remaining, activeBrowserTabId, activeWorkspaceRoot, activeComputerTab, workspaceTabOrder: order }
      })
      // `artifact` neighbour ⇒ that global tab takes over; otherwise nothing artifact-shaped shows.
      if (!wasActive) return closed
      const artifactNeighbor = neighbor as TabEntry | null
      return setArtifactActivation(
        closed,
        action.sessionId,
        artifactNeighbor && artifactNeighbor.kind === 'artifact' ? artifactNeighbor.id : null,
      )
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
    case 'ui/openComputerTab': {
      // Cross-session uniqueness per bot: for every OTHER session whose openedComputerBotId === action.botId,
      // clear its openedComputerBotId, activeComputerTab, and remove computer entry from order.
      const tabs = artifactTabsOf(state)
      let next = state
      for (const row of state.sessions) {
        if (row.id === action.sessionId) continue
        if (row.openedComputerBotId !== action.botId) continue
        next = mapSession(next, row.id, (s) => {
          const order = removeComputerTab(ensureOrder(s, tabs), action.botId)
          return {
            ...s,
            openedComputerBotId: null,
            activeComputerTab: false,
            workspaceTabOrder: order,
          }
        })
      }
      // In target session: if already has different openedComputerBotId, replace it in order
      // If same botId already open, keep position and just activate
      const opened = mapSession(next, action.sessionId, (s) => {
        const wasDifferent = s.openedComputerBotId && s.openedComputerBotId !== action.botId
        const baseOrder = ensureOrder(s, tabs)
        // Remove existing computer entry if any
        const withoutComputer = baseOrder.filter((e) => e.kind !== 'computer')
        // Add computer entry at the end (or replace if wasDifferent)
        const newOrder = appendTab(withoutComputer, { kind: 'computer', id: action.botId })
        return {
          ...s,
          openedComputerBotId: action.botId,
          activeComputerTab: true,
          activeBrowserTabId: null,
          activeWorkspaceRoot: null,
          workspaceTabOrder: newOrder,
        }
      })
      // Clear artifact activation when computer tab is active
      return setArtifactActivation(opened, action.sessionId, null)
    }
    case 'ui/selectComputerTab': {
      // Select an already-open computer tab (activate it)
      const selected = mapSession(state, action.sessionId, (s) => {
        if (s.openedComputerBotId !== action.botId) return s
        return {
          ...s,
          activeComputerTab: true,
          activeBrowserTabId: null,
          activeWorkspaceRoot: null,
        }
      })
      // Clear artifact activation when computer tab is active
      return setArtifactActivation(selected, action.sessionId, null)
    }
    case 'ui/closeComputerTab': {
      // Close a computer tab: clear openedComputerBotId, activeComputerTab, remove from order
      const tabs = artifactTabsOf(state)
      let neighbor: TabEntry | null = null
      let wasActive = false
      const closed = mapSession(state, action.sessionId, (s) => {
        if (s.openedComputerBotId !== action.botId) return s
        const before = ensureOrder(s, tabs)
        wasActive = !!(s.activeComputerTab); neighbor = s.activeComputerTab ? neighborAfterRemove(before, 'computer', action.botId) : null
        const order = removeComputerTab(before, action.botId)
        let activeComputerTab = s.activeComputerTab
        let activeBrowserTabId = s.activeBrowserTabId
        let activeWorkspaceRoot = s.activeWorkspaceRoot
        if (s.activeComputerTab) {
          if (neighbor && neighbor.kind === 'browser') {
            activeComputerTab = false
            activeBrowserTabId = neighbor.id
          } else if (neighbor && neighbor.kind === 'workspace') {
            activeComputerTab = false
            activeBrowserTabId = null
            activeWorkspaceRoot = neighbor.id
          } else if (neighbor && neighbor.kind === 'artifact') {
            activeComputerTab = false
            // Artifact takes over via setArtifactActivation
          } else {
            activeComputerTab = false
            activeBrowserTabId = null
            activeWorkspaceRoot = null
          }
        }
        return {
          ...s,
          openedComputerBotId: null,
          activeComputerTab,
          activeBrowserTabId,
          activeWorkspaceRoot,
          workspaceTabOrder: order,
        }
      })
      // Activate neighbor artifact if present
      if (!wasActive) return closed
      const artifactNeighbor = neighbor as TabEntry | null
      return setArtifactActivation(
        closed,
        action.sessionId,
        artifactNeighbor && artifactNeighbor.kind === 'artifact' ? artifactNeighbor.id : null,
      )
    }
    case 'ui/openWorkspaceTab': {
      // Open (or re-select) a slides-workspace tab keyed by its project root.
      // L4 dispatches this after `workspace:open` resolves with { root, tabId }.
      const tabs = artifactTabsOf(state)
      const opened = mapSession(state, action.sessionId, (s) => {
        const prev = s.workspaces ?? {}
        const prior = prev[action.root]
        const next = {
          ...prev,
          [action.root]: mergeWorkspaceMirror(prior, {
            status: action.status,
            port: action.port,
            url: action.url,
            tabId: action.tabId,
          }),
        }
        return {
          ...s,
          workspaces: next,
          activeWorkspaceRoot: action.root,
          activeBrowserTabId: null,
          activeComputerTab: false,
          workspaceTabOrder: appendTab(ensureOrder(s, tabs), { kind: 'workspace', id: action.root }),
        }
      })
      // A workspace tab takes over THIS session's view; another session's artifact tab stays put.
      return setArtifactActivation(opened, action.sessionId, null)
    }
    case 'ui/selectWorkspaceTab': {
      const selected = mapSession(state, action.sessionId, (s) => {
        if (!(s.workspaces ?? {})[action.root]) return s
        return { ...s, activeWorkspaceRoot: action.root, activeBrowserTabId: null, activeComputerTab: false }
      })
      return setArtifactActivation(selected, action.sessionId, null)
    }
    case 'ui/closeWorkspaceTab': {
      const tabs = artifactTabsOf(state)
      let neighbor: TabEntry | null = null
      let wasActive = false
      const closed = mapSession(state, action.sessionId, (s) => {
        const prev = s.workspaces ?? {}
        if (!prev[action.root]) return s
        const remaining = { ...prev }
        delete remaining[action.root]
        const before = ensureOrder(s, tabs)
        wasActive = !!(s.activeWorkspaceRoot === action.root); neighbor = s.activeWorkspaceRoot === action.root ? neighborAfterRemove(before, 'workspace', action.root) : null
        const order = removeTab(before, 'workspace', action.root)
        let activeWorkspaceRoot = s.activeWorkspaceRoot
        let activeBrowserTabId = s.activeBrowserTabId
        let activeComputerTab = s.activeComputerTab
        if (s.activeWorkspaceRoot === action.root) {
          if (neighbor && neighbor.kind === 'workspace') {
            activeWorkspaceRoot = neighbor.id
            activeComputerTab = false
          } else if (neighbor && neighbor.kind === 'browser') {
            activeWorkspaceRoot = null
            activeBrowserTabId = neighbor.id
            activeComputerTab = false
          } else if (neighbor && neighbor.kind === 'computer') {
            activeWorkspaceRoot = null
            activeBrowserTabId = null
            activeComputerTab = true
          } else {
            activeWorkspaceRoot = null
            activeComputerTab = false
            if (!neighbor || neighbor.kind !== 'artifact') activeBrowserTabId = null
          }
        }
        return {
          ...s,
          workspaces: Object.keys(remaining).length ? remaining : undefined,
          activeWorkspaceRoot,
          activeBrowserTabId,
          activeComputerTab,
          workspaceTabOrder: order,
        }
      })
      if (!wasActive) return closed
      const artifactNeighbor = neighbor as TabEntry | null
      return setArtifactActivation(
        closed,
        action.sessionId,
        artifactNeighbor && artifactNeighbor.kind === 'artifact' ? artifactNeighbor.id : null,
      )
    }
    case 'ui/updateWorkspaceState': {
      // Idempotence gate (see mergeWorkspaceMirror): when a push does not change any
      // session's mirror, `applyWorkspaceState` hands back the SAME map and we hand
      // back the SAME state object. React bails out, so a duplicate push costs zero
      // renders and cannot re-fire the effect that issued the IPC.
      const sessions = state.sessions.map((s) => {
        if (s.id !== action.sessionId) return s
        const next = applyWorkspaceState(s.workspaces, action)
        if (next === s.workspaces) return s
        return { ...s, workspaces: next }
      })
      const unchanged = sessions.every((s, i) => s === state.sessions[i])
      return unchanged ? state : { ...state, sessions }
    }
    case 'ui/closeArtifact': {
      // #192 (lane L3): close a tab of the GLOBAL strip.
      if (!action.artifactId) {
        // No id = AppShell's COLLAPSE path ("hide the panel"), an explicit user action, so it
        // drops the selection whatever session owns the tab — the panel must close even when the
        // tab showing was opened from the Library for another chat. The tab itself stays open.
        // (The owner-scoped `null` in `setArtifactActivation` is for IMPLICIT takeovers: a browser
        // or workspace tab of session A must not hide an artifact tab session B opened.)
        return syncArtifactTabState(state, artifactTabsOf(state), null)
      }
      return closeArtifactTabGlobal(state, action.artifactId)
    }
    case 'artifact/remove': {
      // #157: main deleted the document (`artifact:changed` carried `deleted:true`). Drop the
      // card from the store — a persisted session keeps it forever otherwise, which is exactly
      // the ghost card that survived reloads — and close its tab through the ONE shared rule.
      // Idempotent: an id this session does not have is an exact state no-op (no throw).
      // #192 (lane L3): the tab itself is global, so it is closed from the global strip even
      // when the owning row is already gone.
      const idx = state.sessions.findIndex((s) => s.id === action.sessionId)
      const withCard =
        idx < 0
          ? state
          : (() => {
              const target = state.sessions[idx]
              if (!target.artifacts.some((a) => a.id === action.artifactId)) return state
              const sessions = [...state.sessions]
              sessions[idx] = {
                ...target,
                updatedAt: action.silent ? target.updatedAt : Date.now(),
                artifacts: target.artifacts.filter((a) => a.id !== action.artifactId),
              }
              return { ...state, sessions }
            })()
      const closed = closeArtifactTabGlobal(withCard, action.artifactId)
      // A row that lost its last card but never had the tab open is still an exact no-op.
      return withCard === state && closed === withCard ? state : closed
    }
    case 'session/clearActive':
      // #192 (lane L3): ONLY the selection clears. The global artifact tab strip is not
      // session state — it survives going "home" exactly like it survives a session switch.
      return { ...state, activeSessionId: null }
    case 'session/rename':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, title: action.title } : s
        )
      }
    case 'session/setPermissionMode':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, permissionMode: action.permissionMode } : s
        )
      }
    case 'session/setModelOverride':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, modelOverride: action.modelOverride } : s
        )
      }
    case 'session/setContextUsage':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, contextUsage: action.contextUsage } : s
        )
      }
    case 'session/setProjectPath':
      // 主 chat 不挂项目文件夹（设计）：选择器不渲染之外，reducer 也直接吞掉，
      // 免得历史残留或插件直派的 projectPath 又能绑上。
      if (isMainChat(action.sessionId)) return state
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, projectPath: action.projectPath } : s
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
          s.id === action.sessionId
            ? {
                ...s,
                draftAttachments: action.draftAttachments,
                // omitted draftText = leave unchanged (attach-only callers)
                ...(action.draftText !== undefined ? { draftText: action.draftText } : {}),
                // Lane B1 (#284): omit draftMentions = leave unchanged (mention-only callers)
                ...(action.draftMentions !== undefined ? { draftMentions: action.draftMentions } : {}),
              }
            : s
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
    case 'message/prependOlder': {
      const sid = action.sessionId
      return {
        ...state,
        sessions: state.sessions.map((s) => {
          if (s.id !== sid) return s
          // F4 — dedupe by id against BOTH what the transcript already shows and
          // the page being prepended (a replayed/overlapping page must never
          // paint a row twice). Order stays oldest → newest: the older page is
          // prepended in its own ascending order, ahead of the current window.
          const seen = new Set(s.messages.map((m) => String(m.id)))
          const older: typeof s.messages = []
          for (const m of action.messages) {
            const key = String(m.id)
            if (seen.has(key)) continue
            seen.add(key)
            older.push(m)
          }
          if (!older.length) return s
          return { ...s, messages: [...older, ...s.messages] }
        }),
      }
    }
    case 'hydrate':
      return {
        ...action.store,
        sessions: action.store.sessions.map((s) => drainPendingToExistingAssistants(s)),
      }
    default:
      return state
  }
}

interface SessionContextValue {
  store: SessionsStore
  dispatch: Dispatch<SessionAction>
  /**
   * #165 主动消息的未读点。**#177：功能已删**（main 不再推 `agent:proactive`，本
   * context 也不再订阅），所以它恒为 false —— 字段留着只因为侧栏
   * （layout/LeftSidebar.tsx）还在读它，而那个文件不在本 lane 的管辖范围。
   * 未读不是持久状态：从来就没有落盘，现在更没有东西会置它。
   */
  proactiveUnread: boolean
  /** 用户已经看到主 chat 了（切过去 / 点侧栏那一项）⇒ 清掉未读点。 */
  markProactiveRead: () => void
  // ── F4 pagination, reactive surface (「加载更早消息」) ─────────────────────
  // `paginationRef` stays the synchronous source of truth for the re-entrancy
  // guard (a scroll handler can fire twice before React commits); these three
  // read a mirrored React state so MessageList can RENDER the older-page button
  // and its loading label. Without the mirror a session whose last page folds
  // into one rail + one short summary has no scrollbar, so the scroll-top
  // listener can never fire and older history is unreachable from the UI.
  hasOlderMessages: (sessionId: string) => boolean
  loadingOlderMessages: (sessionId: string) => boolean
  loadOlderMessages: (sessionId: string) => Promise<boolean>
}

// ── §1 P1: display-cache write cadence ─────────────────────────────────────────
// The persist effect used to be a bare trailing-edge debounce: every `store` change
// cancelled the pending 400ms timer and re-armed it. During a live turn the store
// changes many times per second (stream deltas, tool rows, agent/setRunning, queue
// updates), so the timer was always cancelled before it could fire — `saveSessions`
// ran once at boot and then only from the F3 visibilitychange/beforeunload flush.
// A crash (kill -9 / OOM / power loss) therefore lost the whole turn's UI state.
//
// The debounce stays (it exists so a token stream does not JSON.stringify the store
// on every delta), but it is now **trailing-edge WITH A MAXIMUM WAIT**: at most
// SAVE_MAX_INTERVAL_MS may elapse between two writes. A change that arrives after
// that deadline writes immediately instead of pushing the write further away, and
// while a change stream is running the pending timer is re-armed with a deadline
// clamp (`min(SAVE_DEBOUNCE_MS, deadline - now)`), so it can never be cancelled and
// recreated forever without ever firing.
//
// The write always reads the live state through `read` (SessionProvider passes
// storeRef.current), never a snapshot captured when the timer was armed.
//
// Pure + exported so apps/desktop/scripts/persistCadence.selfcheck.mjs can pin the
// cadence under fake timers. One module constant — no per-call interval, no options.
export const SAVE_DEBOUNCE_MS = 400
export const SAVE_MAX_INTERVAL_MS = 5000

export interface PersistCadence {
  /** Record one `store` change. Returns true when it wrote synchronously. */
  touch: () => boolean
  /** Drop the pending timer. Only for unmount — the F3 flush never calls it. */
  cancel: () => void
  /** ms epoch of the last write this cadence issued (0 = never). Test/diag only. */
  lastSaveAt: () => number
}

export function createPersistCadence(read: () => SessionsStore, write: (store: SessionsStore) => void): PersistCadence {
  let timer: number | null = null
  let lastSave = Date.now()
  const fire = (): void => {
    timer = null
    lastSave = Date.now()
    write(read())
  }
  const touch = (): boolean => {
    const now = Date.now()
    const deadline = lastSave + SAVE_MAX_INTERVAL_MS
    if (now >= deadline) {
      // Overdue by the max wait: write now, never reschedule.
      if (timer !== null) window.clearTimeout(timer)
      fire()
      return true
    }
    // Otherwise trailing-edge debounce, clamped so it cannot slip past the deadline.
    if (timer !== null) window.clearTimeout(timer)
    timer = window.setTimeout(fire, Math.min(SAVE_DEBOUNCE_MS, deadline - now))
    return false
  }
  return {
    touch,
    cancel: () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    },
    lastSaveAt: () => lastSave,
  }
}

const SessionContext = createContext<SessionContextValue | null>(null)

export function SessionProvider({ children }: { children: ReactNode }): JSX.Element {
  const [store, rawDispatch] = useReducer(reducer, null, createInitialState)
  const storeRef = useRef(store)
  storeRef.current = store
  const activeSessionIdRef = useRef<string | null>(null)

  // F4 ui-events append queue — 200ms merge, fail-warn, never blocks render
  const uiQueueRef = useRef<Map<string, { id: string; patch: Record<string, unknown>; kind: 'msg' | 'ask' | 'title' | 'meta' }[]>>(new Map())
  const uiTimerRef = useRef<number | null>(null)
  const flushUiQueue = (): void => {
    const q = uiQueueRef.current
    if (!q.size) return
    const snapshot = new Map(q)
    q.clear()
    for (const [sessionId, items] of snapshot) {
      // merge by (kind,id): later patch overwrites earlier keys
      const merged = new Map<string, Record<string, unknown>>()
      const kinds = new Map<string, 'msg' | 'ask' | 'title' | 'meta'>()
      for (const it of items) {
        const key = `${it.kind}:${it.id}`
        const prev = merged.get(key) ?? {}
        merged.set(key, { ...prev, ...it.patch })
        kinds.set(key, it.kind)
      }
      for (const [key, patch] of merged) {
        const sep = key.indexOf(':')
        const kind = kinds.get(key)!
        const id = key.slice(sep + 1)
        void (window.api as unknown as { sessionAppendUiEvent: (p: unknown) => Promise<unknown> }).sessionAppendUiEvent({ sessionId, kind, id, patch }).then((r: unknown) => {
          const ok = (r as { ok?: boolean })?.ok
          if (ok === false) console.warn('[ui-events] append rejected', sessionId, kind, id, (r as { message?: string }).message)
        }).catch((err) => console.warn('[ui-events] append failed', err))
      }
    }
  }
  const queueUiEvent = (sessionId: string, kind: 'msg' | 'ask' | 'title' | 'meta', id: string, patch: Record<string, unknown>): void => {
    if (!sessionId || !id) return
    const q = uiQueueRef.current
    const arr = q.get(sessionId) ?? []
    arr.push({ id, kind, patch })
    q.set(sessionId, arr)
    if (uiTimerRef.current == null) {
      uiTimerRef.current = window.setTimeout(() => {
        uiTimerRef.current = null
        flushUiQueue()
      }, 200) as unknown as number
    }
  }
  // flush on unmount/hide
  useEffect(() => {
    const onHide = (): void => { if (document.visibilityState === 'hidden') flushUiQueue() }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      if (uiTimerRef.current != null) window.clearTimeout(uiTimerRef.current)
      flushUiQueue()
    }
  }, [])

  /**
   * Locator written into ui-events patches (`__loc`) so the projection can join
   * a live uuid-keyed row back to pi's transcript id (which is `hist-*` on
   * reload). `prefix` is the first 64 content chars; `createdAt` disambiguates
   * identical rows. See `__loc` handling in sessionProjection.ts.
   */
  const locatorForMessage = (
    m: { role?: unknown; content?: unknown; createdAt?: unknown } | undefined,
  ): Record<string, unknown> | undefined => {
    if (!m || typeof m.role !== 'string' || !m.role) return undefined
    return {
      role: m.role,
      prefix: typeof m.content === 'string' ? m.content.slice(0, 64) : '',
      ...(typeof m.createdAt === 'number' ? { createdAt: m.createdAt } : {}),
    }
  }
  const locatorForId = (sessionId: string, messageId: string): Record<string, unknown> | undefined => {
    const m = storeRef.current.sessions.find((s) => s.id === sessionId)?.messages.find((x) => x.id === messageId)
    return locatorForMessage(m)
  }

  const dispatch: Dispatch<SessionAction> = useCallback((action) => {
    if (action.type === 'session/delete') {
      const sess = storeRef.current.sessions.find((s) => s.id === action.sessionId)
      for (const tab of sess?.openedBrowserTabs ?? []) {
        void window.api.browser.close({ tabId: tab.id })
      }
    }
    // F4 ui-events: mirror the DURABLE per-message UI metadata to disk.
    // keep dispatch pure — side effect after rawDispatch would double-fire on re-render, so do before
    if (action.type === 'message/append') {
      const m = action.message as Message
      for (const key of DURABLE_MESSAGE_FIELDS) {
        const value = (m as unknown as Record<string, unknown>)[key]
        if (value === undefined || value === null) continue
        if (Array.isArray(value) && value.length === 0) continue
        const loc = locatorForMessage(m)
        queueUiEvent(action.sessionId, 'msg', m.id, { [key]: value, ...(loc ? { __loc: loc } : {}) })
      }
      // Persist the user's own text: when a send dies before pi logs it (model
      // preflight failure) the transcript stays empty, so this is the only disk
      // copy — the projection synthesizes the message from it on restart.
      if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
        const loc = locatorForMessage(m)
        queueUiEvent(action.sessionId, 'msg', m.id, {
          role: 'user',
          content: m.content,
          createdAt: m.createdAt,
          ...(loc ? { __loc: loc } : {}),
        })
      }
    } else if (action.type === 'message/update') {
      // `undefined` = the action did not touch the field (reducer: untouched);
      // explicit null / empty array = a clear, persisted as null so the
      // projection does not resurrect the previous value after a restart (e.g.
      // an edit that removed every @KB reference from a message).
      // `skipUiEvent` means the host already persisted this update (e.g. an
      // agent->user reaction broadcast that main wrote to ui-events.jsonl), so
      // writing it again would duplicate the row.
      if (action.skipUiEvent !== true) {
        const patch: Record<string, unknown> = {}
        for (const key of DURABLE_MESSAGE_FIELDS) {
          const value = (action as unknown as Record<string, unknown>)[key]
          if (value === undefined) continue
          if (value === null || (Array.isArray(value) && value.length === 0)) {
            patch[key] = null
            continue
          }
          patch[key] = value
        }
        // Reactions persist as a PER-ACTOR patch, never as the whole merged
        // record: `buildReactionUiPatch` only names the actor that changed, so
        // a user retraction cannot erase the agent's sibling reaction.
        if (action.reactionsPatch !== undefined) {
          patch.reactions = action.reactionsPatch
        }
        if (Object.keys(patch).length) {
          const target = storeRef.current.sessions
            .find((s) => s.id === action.sessionId)
            ?.messages.find((m) => m.id === action.messageId)
          const loc = locatorForMessage(target)
          if (loc) patch.__loc = loc
          if (typeof target?.entryId === 'string' && target.entryId) {
            patch.__entryId = target.entryId
          }
          queueUiEvent(action.sessionId, 'msg', action.messageId, patch)
          // A tapback must survive an immediate reload: flush the debounced
          // ui-event queue right away instead of waiting out the 200ms window.
          if (action.reactionsPatch !== undefined) {
            if (uiTimerRef.current != null) {
              window.clearTimeout(uiTimerRef.current)
              uiTimerRef.current = null
            }
            flushUiQueue()
          }
        }
      }
    } else if (action.type === 'artifact/append' && action.artifact) {
      const mid = (action as unknown as { messageId?: string }).messageId
      if (mid) {
        const { id: artifactId, sessionId: artifactSessionId } = action.artifact
        const loc = locatorForId(artifactSessionId, mid)
        // ui-events folds later patches OVER earlier ones per key, so this patch
        // must carry the whole merged array: a bare [artifactId] would drop the
        // ids already on this message once the projection replaces the row.
        const prevIds = storeRef.current.sessions
          .find((s) => s.id === artifactSessionId)
          ?.messages.find((m) => m.id === mid)?.artifactIds
        queueUiEvent(artifactSessionId, 'msg', mid, {
          artifactIds: uniqueArtifactIds([...(prevIds ?? []), artifactId]),
          ...(loc ? { __loc: loc } : {}),
        })
      }
    }
    rawDispatch(action)
  }, [])

  // Debounce persist — stream tokens would otherwise JSON.stringify+localStorage every delta (jank).
  // §1: trailing-edge WITH a max wait (SAVE_MAX_INTERVAL_MS) — a bare 400ms debounce was
  // cancelled by every stream delta and never fired, so a crash lost the turn. The cadence
  // owns its timer: cancelling it here on each `store` change is exactly the bug being fixed,
  // so this effect has no cleanup; only unmount does (below).
  const persistCadenceRef = useRef<PersistCadence | null>(null)
  if (persistCadenceRef.current === null) {
    persistCadenceRef.current = createPersistCadence(() => storeRef.current, (s) => saveSessions(s))
  }
  useEffect(() => {
    persistCadenceRef.current?.touch()
  }, [store])

  useEffect(() => () => persistCadenceRef.current?.cancel(), [])

  // F3: immediate flush on hide/close —堵 400ms 尾丢 (visibilitychange + beforeunload)
  useEffect(() => {
    const flush = () => {
      try { saveSessions(storeRef.current) } catch {}
    }
    const onVis = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('beforeunload', flush)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('beforeunload', flush)
    }
  }, [])

  // 挂载时一次性把渲染层已有的会话级 modelOverride 同步到主进程，保证外部 IM 渠道升级/重启后立即生效。
  useEffect(() => {
    const sync = window.api?.sessionSetModelOverride
    if (typeof sync !== 'function') return
    for (const s of storeRef.current.sessions) {
      const mo = s.modelOverride
      if (typeof mo?.providerId === 'string' && mo.providerId && typeof mo.modelId === 'string' && mo.modelId) {
        void sync({ sessionId: s.id, modelOverride: mo }).catch(() => {})
      }
    }
  }, [])

  useEffect(() => {
    const unsub = window.api.onArtifactChanged((payload: unknown) => {
      const p = payload as {
        sessionId?: string
        artifactId?: string
        id?: string
        deleted?: boolean
        meta?: { format?: Artifact['format']; title?: string }
      }
      if (!p.sessionId || !(p.artifactId || p.id)) return
      console.debug('[artifact] renderer_received', p.sessionId, p.artifactId ?? p.id, p.deleted ? 'deleted' : '')
      // #157: ONE decision function for all three shapes (remove / update / append), so the
      // delete branch cannot drift away from what the selfcheck drives. A remove for an id this
      // store does not have returns null — no state change, no throw.
      const decision = artifactEventAction(p, storeRef.current.sessions)
      if (!decision) return
      if (decision.type === 'artifact/remove') {
        rawDispatch({ type: 'artifact/remove', sessionId: decision.sessionId, artifactId: decision.artifactId, silent: true })
        return
      }
      const artifactId = decision.artifactId
      const session = storeRef.current.sessions.find((s) => s.id === decision.sessionId)
      // A: if no container, ensure stub before append (reducer also heals, but
      // dispatch ordering here guarantees session exists before artifact/append).
      if (!session) {
        console.warn('[artifact:changed] missing session container, creating stub', decision.sessionId)
        rawDispatch({ type: 'session/create', sessionId: decision.sessionId, activate: false })
      }
      if (decision.type === 'artifact/update') {
        rawDispatch({
          type: 'artifact/update',
          sessionId: decision.sessionId,
          artifactId,
          ...(decision.format ? { format: decision.format } : {}),
          ...(decision.title ? { title: decision.title } : {}),
          silent: true,
        })
      } else {
        // Main-side ingest (session:ingestFiles → artifact card) never goes
        // through the agent tool_end path — append it here so QQ/media cards
        // surface in the session workspace without an agent run.
        rawDispatch({
          type: 'artifact/append',
          artifact: {
            id: artifactId,
            sessionId: decision.sessionId,
            createdAt: Date.now(),
            kind: 'tool-result',
            title: decision.title || '',
            summary: '',
            format: decision.format,
          },
          silent: true,
        })
      }
    })
    return unsub
  }, [])

  useEffect(() => {
    const unsub = window.api.onSessionsChanged((payload: unknown) => {
      const p = payload as {
        sessionId?: string
        deleted?: boolean
        relativeDir?: string
        title?: string
        permissionMode?: Session['permissionMode']
        transcriptUpdated?: boolean
      }
      if (!p.sessionId) return
      if (p.deleted) {
        // Main-side deletion (user delete, automation purge, or a future
        // startup reconciliation broadcast) → drop it from the renderer list.
        // Idempotent: session/delete filters by id, so an already-removed id
        // (e.g. the sidebar already dispatched after its own sessionDeleteDir)
        // is a no-op. This is the renderer-side half of ghost-session
        // reconciliation; see round10-F report.
        rawDispatch({ type: 'session/delete', sessionId: p.sessionId })
        return
      }
      // #275: the transcript grew outside a run (a new bot's first greeting is
      // written 1–5s after `bots:create`). This chat was already rehydrated while
      // it was empty, so drop the mark and — when it is the open one — re-run the
      // F4 projection now. Returns before the create/setDir path on purpose: a
      // greeting must never mint a row for a chat the user is not looking at.
      if (p.transcriptUpdated) {
        _rehydrateIds.current.delete(p.sessionId)
        if (p.sessionId === storeRef.current.activeSessionId) setRehydrateTick((n) => n + 1)
        return
      }
      if (!storeRef.current.sessions.some((s) => s.id === p.sessionId)) {
        // Broadcast carry-over for a background automation/plugin run: create
        // the container without switching the user's active session.
        rawDispatch({ type: 'session/create', sessionId: p.sessionId, activate: false })
      }
      // Pack fires (automation plugin jobs) carry their on-disk identity + title:
      // without setDir the row is not history and stays invisible live.
      if (typeof p.relativeDir === 'string' && p.relativeDir) {
        const parts = p.relativeDir.split('/')
        const folderName = parts[parts.length - 1] ?? ''
        const createdDate = parts[0] ?? ''
        if (folderName) {
          rawDispatch({
            type: 'session/setDir',
            sessionId: p.sessionId,
            sessionDir: p.relativeDir,
            createdDate,
            folderName,
          })
        }
      }
      if (typeof p.title === 'string' && p.title.trim()) {
        rawDispatch({ type: 'session/rename', sessionId: p.sessionId, title: p.title.trim().slice(0, 60) })
      }
      if (p.permissionMode) {
        rawDispatch({ type: 'session/setPermissionMode', sessionId: p.sessionId, permissionMode: p.permissionMode })
      }
    })
    return unsub
  }, [])

  // #177（用户决定）：主动消息（proactive）功能**已删除** —— 这里不再订阅
  // `onProactive` / `onProactiveOpen`，main 也不再往 `agent:proactive` 推任何东西。
  // 保留下来的「通知」是另一条链路：后台 run 跑完由 agentIpc →
  // notify/backgroundNotice.ts 发系统通知，点它走下面的 `onRunNoticeOpen`。
  //
  // `proactiveUnread` / `markProactiveRead` 暂时保留：侧栏（layout/LeftSidebar.tsx，
  // 不在本 lane 的文件集里）还在读这个字段。既然没有任何代码再把它置 true，那
  // 个小圆点永远不亮 —— 字段是死的，不造成行为回退。
  //
  // #249 —— 未读改成按 Bot 存（`Record<botId, boolean>`）：切换 Bot 后每个 Bot 的小
  // 圆点各算各的。对外暴露的 `proactiveUnread` 仍是**当前 Bot** 的布尔值，所以侧栏
  // 那句 `if (proactiveUnread)` 一行不用改。
  const [proactiveUnreadByBot, setProactiveUnreadByBot] = useState<Record<string, boolean>>({})
  const activeBotId = store.activeBotId ?? DEFAULT_BOT_ID
  const proactiveUnread = proactiveUnreadByBot[activeBotId] === true

  // QA-1026 §6：后台 run（定时任务 / 不在前台时的 run）跑完会发系统通知，点它
  // 回到那个会话。payload 形状不对（空 sessionId）就丢掉，绝不切到一个不存在的会话。
  useEffect(() => {
    if (typeof window.api.onRunNoticeOpen !== 'function') return
    const unsub = window.api.onRunNoticeOpen((payload: unknown) => {
      const sid = (payload as { sessionId?: unknown } | null)?.sessionId
      if (typeof sid !== 'string' || !sid) return
      const target = storeRef.current.sessions.find((s) => s.id === sid)
      if (!target) return
      const targetBotId =
        target.botId ?? botIdFromMainChatId(sid) ?? storeRef.current.activeBotId ?? DEFAULT_BOT_ID
      if (targetBotId !== (storeRef.current.activeBotId ?? DEFAULT_BOT_ID)) {
        rawDispatch({ type: 'session/setActiveBot', botId: targetBotId })
      }
      rawDispatch({ type: 'session/select', sessionId: sid })
    })
    return unsub
  }, [])

  /** 用户在（本 Bot 的）主 chat 页面上 ⇒ 未读点没有意义。进入主 chat 的任何路径都会清。 */
  useEffect(() => {
    if (!isMainChat(store.activeSessionId)) return
    const botId = botIdFromMainChatId(store.activeSessionId) ?? store.activeBotId ?? DEFAULT_BOT_ID
    setProactiveUnreadByBot((prev) => (prev[botId] ? { ...prev, [botId]: false } : prev))
  }, [store.activeSessionId, store.activeBotId])

  const markProactiveRead = useCallback(() => {
    setProactiveUnreadByBot((prev) => (prev[activeBotId] ? { ...prev, [activeBotId]: false } : prev))
  }, [activeBotId])

  // External/off-run artifact creates (renderer artifactCreate, a plugin card, a
  // second window) only announce themselves on `artifact:changed`, which no
  // renderer listener consumed — the artifact existed on disk while the chat
  // stayed empty until a manual reload, and even then the transcript heuristic
  // could not place it. Re-read the list for that session and append the ones we
  // do not have yet; `artifact/append` owns the message binding.
  useEffect(() => {
    if (typeof window.api.onArtifactChanged !== 'function') return
    const unsub = window.api.onArtifactChanged((payload: unknown) => {
      const p = payload as { id?: string; artifactId?: string; sessionId?: string; deleted?: boolean }
      const sid = p.sessionId
      const id = p.artifactId ?? p.id
      if (!sid || !id || p.deleted) return
      const s = storeRef.current.sessions.find((x) => x.id === sid)
      if (!s) return
      void (async () => {
        try {
          const res = (await window.api.artifactList({ sessionId: sid })) as
            | { ok: true; value?: unknown }
            | { ok: false }
          if (!res?.ok) return
          const list = (Array.isArray(res.value) ? res.value : (res.value as { artifacts?: unknown })?.artifacts) as
            | Array<Record<string, unknown>>
            | undefined
          const hit = list?.find((a) => (a as { id?: string }).id === id) as never | undefined
          if (hit) rawDispatch({ type: 'artifact/append', artifact: hit, silent: true })
        } catch (err) {
          console.warn('[artifact:changed] refresh failed:', err)
        }
      })()
    })
    return unsub
  }, [])

  // P (round12): mount-time pull reconciliation — deterministically prune
  // sessions whose folders no longer exist on disk, independent of push
  // broadcast timing (a slow renderer mount can miss `session:changed`). Runs
  // once per mount; idempotent; failures only warn (never block the UI).
  // Active-session handoff is delegated to the existing `session/delete`
  // reducer (prefer first non-auto_sess_, else null). Read-only on disk.
  const pullReconciledRef = useRef(false)
  useEffect(() => {
    if (pullReconciledRef.current) return
    pullReconciledRef.current = true
    // P1 fix (a): only reconcile sessions that have messages. Empty sessions
    // (user just created, never sent) have no folder/index yet — they look
    // "missing" to listExistingSessionIds but are just UI placeholders.
    // Pruning them makes a newly created session vanish on next reload.
    // Reason for (a) over (b): single renderer guard, zero main/index risk;
    // (b) would need to expose tombstone set and distinguish unknown vs ghost,
    // more surface for reconcileIndex/tombstone regression. Empty exempt is
    // harmless: a placeholder with 0 messages costs nothing and will be
    // correctly created on first send via ensureSessionDir.
    // Tombstone still wins for non-empty sessions (main reports missing).
    // S1: localStorage carries no messages (disk is SoR). All sessions look
    // "empty" to the old `messages.length > 0` guard, so reconciling only
    // those would never prune ghosts. Reconcile by presence (id), not by chat
    // body — empty stubs still have an index entry and are real sessions.
    const ids = storeRef.current.sessions.map((s) => s.id)
    if (ids.length === 0) {
      // Still run adopt even when nothing to prune (empty new user, cold start).
      void adoptMissingIndexEntries()
      return
    }
    void (async () => {
      try {
        const res = (await window.api.sessionReconcile({ sessionIds: ids })) as unknown as
          | { ok: true; value?: { missingIds?: string[] } }
          | { ok: false; message?: string }
        const missing = res?.ok ? (res.value?.missingIds ?? []) : []
        if (missing.length) {
          for (const id of missing) {
            rawDispatch({ type: 'session/delete', sessionId: id })
          }
        }
      } catch (err) {
        console.warn('[session] mount pull reconcile failed:', err)
      } finally {
        void adoptMissingIndexEntries()
      }
    })()
  }, [])

  // S2: adopt — index has entry, renderer missing it (localStorage overflow / crash).
  // Pure decision in sessionAdopt.ts, never adopts orphans, never revives tombstone/auto.
  const adoptInFlightRef = useRef(false)
  async function adoptMissingIndexEntries(): Promise<void> {
    if (adoptInFlightRef.current) return
    adoptInFlightRef.current = true
    try {
      const raw = (await (window.api as unknown as { sessionListIndex: () => Promise<unknown> }).sessionListIndex()) as unknown as
        | { ok: true; value: { entries?: unknown[]; deleted?: string[] } }
        | { ok: false }
        | null
      const entries = (raw as { ok: boolean; value?: { entries?: unknown[] } })?.ok
        ? ((raw as { ok: true; value: { entries?: unknown[] } }).value?.entries ?? [])
        : []
      const deletedArr = (raw as { ok: boolean; value?: { deleted?: string[] } })?.ok
        ? ((raw as { ok: true; value: { deleted?: string[] } }).value?.deleted ?? [])
        : []
      if (!entries.length) return
      const { computeAdoptEntries, adoptEntryToOpen } = await import('./sessionAdopt')
      const localIds = new Set(storeRef.current.sessions.map((s) => s.id))
      const deleted = new Set(Array.isArray(deletedArr) ? deletedArr.filter((x): x is string => typeof x === 'string') : [])
      for (const entry of entries as { sessionId?: string; title?: string; projectPath?: string; firstMessageAt?: number; botId?: string }[]) {
        if (typeof entry?.sessionId !== 'string' || !localIds.has(entry.sessionId)) continue
        rawDispatch({
          type: 'session/open',
          sessionId: entry.sessionId,
          title: typeof entry.title === 'string' ? entry.title : undefined,
          // Reconcile of an entry the renderer ALREADY has: refresh metadata only.
          // Without `activate: false` this stole the boot selection for every known
          // session (the loop runs once per local id, so the last one won) and the
          // app booted on a random old chat instead of the main chat (main-chat
          // boot spec §3 A2). Same reasoning as the adopt loop below.
          activate: false,
          ...(typeof entry.projectPath === 'string' ? { projectPath: entry.projectPath } : {}),
          ...(typeof entry.botId === 'string' && entry.botId ? { botId: entry.botId } : {}),
          ...(typeof entry.firstMessageAt === 'number' ? { firstMessageAt: entry.firstMessageAt } : {}),
        } as import('../types/session').SessionAction)
      }
      const toAdopt = computeAdoptEntries(localIds, entries as never, deleted)
      if (!toAdopt.length) return
      for (const e of toAdopt) {
        const opened = adoptEntryToOpen(e)
        rawDispatch({
          type: 'session/open',
          sessionId: e.sessionId,
          title: opened.title,
          messages: [],
          artifacts: [],
          // Boot adopt must not steal focus (the app lands on the main chat).
          activate: false,
          ...(opened.createdAt !== undefined ? { createdAt: opened.createdAt } : {}),
          ...((e as unknown as { botId?: unknown }).botId && typeof (e as unknown as { botId?: unknown }).botId === 'string'
            ? { botId: (e as unknown as { botId: string }).botId }
            : {}),
          ...(typeof e.firstMessageAt === 'number' ? { firstMessageAt: e.firstMessageAt } : {}),
          ...(typeof e.projectPath === 'string' ? { projectPath: e.projectPath } : {}),
        } as unknown as import('../types/session').SessionAction)
        if (typeof e.relativeDir === 'string' && e.relativeDir) {
          const parts = e.relativeDir.split('/')
          const folderName = parts[parts.length - 1] ?? e.folderName ?? ''
          const createdDate = typeof e.createdDate === 'string' ? e.createdDate : (parts[0] ?? null)
          if (folderName) {
            rawDispatch({
              type: 'session/setDir',
              sessionId: e.sessionId,
              sessionDir: e.relativeDir,
              createdDate: createdDate ?? '',
              folderName,
            })
          }
        }
      }
    } catch (err) {
      console.warn('[session] adopt failed:', err)
    } finally {
      adoptInFlightRef.current = false
    }
  }

  // B: pull-based self-heal — even if webContents.send was lost (renderer
  // not yet mounted), rehydrate missed artifacts on mount + session switch.
  const healInFlightRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const sid = store.activeSessionId
    if (!sid) return
    if (healInFlightRef.current.has(sid)) return
    healInFlightRef.current.add(sid)
    const existedAtStart = storeRef.current.sessions.some((s) => s.id === sid)
    void (async () => {
      try {
        const res = (await window.api.artifactList({ sessionId: sid })) as unknown as
          | { ok: true; value: { id: string; sessionId: string; format: Artifact['format']; title: string; status?: string; updatedAt: number }[] }
          | { ok: false; message?: string }
          | { id: string; sessionId: string; format: Artifact['format']; title: string }[]
        const items: { id: string; sessionId: string; format: Artifact['format']; title: string }[] =
          Array.isArray(res) ? (res as unknown as typeof items) : ((res as { ok: boolean; value?: typeof items }).ok ? (((res as { ok: true; value: typeof items }).value ?? []) as typeof items) : [])
        if (!items.length) return
        // Re-check AFTER the await: a session deleted while artifactList was
        // in flight must never be resurrected by this self-heal.
        if (existedAtStart && !storeRef.current.sessions.some((s) => s.id === sid)) return
        if (!storeRef.current.sessions.some((s) => s.id === sid)) {
          rawDispatch({ type: 'session/create', sessionId: sid })
        }
        const have = new Set((storeRef.current.sessions.find((s) => s.id === sid)?.artifacts ?? []).map((a) => a.id))
        for (const m of items) {
          if (have.has(m.id)) continue
          have.add(m.id)
          rawDispatch({
            type: 'artifact/append',
            silent: true,
            artifact: {
              id: m.id,
              sessionId: m.sessionId,
              createdAt: (m as { updatedAt?: number }).updatedAt ?? Date.now(),
              kind: 'tool-result',
              title: m.title ?? '',
              summary: '',
              format: m.format,
              status: (m as { status?: Artifact['status'] }).status,
            },
          })
        }
      } catch {
        // heal is best-effort — never break mount
      } finally {
        healInFlightRef.current.delete(sid)
      }
    })()
  }, [store.activeSessionId])

  // F4: projection rehydrate — transcript + ui-events → messages (纯投影)
  // active 切换时：先用 lastPage 首屏(≤50 cache) → 再拉末页分页覆盖
  // 标记: rehydrateDone + pagination cursor per session
  const _rehydrateIds = useRef<Set<string>>(new Set())
  // #275: bumped when a broadcast says a transcript changed mid-life, so the F4
  // effect below re-runs for the ACTIVE chat without touching the id mark logic.
  const [rehydrateTick, setRehydrateTick] = useState(0)
  const paginationRef = useRef<Map<string, { hasMore: boolean; nextBeforeOffset: number | null; loading: boolean }>>(new Map())
  // Mirror of the (hasMore, loading) half of `paginationRef` as React state: the
  // ref is the re-entrancy guard, this is what the transcript renders from.
  const [paginationState, setPaginationState] = useState<Record<string, { hasMore: boolean; loading: boolean }>>({})
  /** Keep BOTH pagination stores in step; skip the state write when nothing the
   *  UI reads actually changed (the cursor `nextBeforeOffset` lives only in the
   *  ref — no consumer renders it, so it must not cause a re-render). */
  const setSessionPagination = useCallback(
    (
      sid: string,
      next: { hasMore: boolean; nextBeforeOffset: number | null; loading: boolean },
    ): void => {
      paginationRef.current.set(sid, next)
      setPaginationState((prev) => {
        const cur = prev[sid]
        if (cur && cur.hasMore === next.hasMore && cur.loading === next.loading) return prev
        return { ...prev, [sid]: { hasMore: next.hasMore, loading: next.loading } }
      })
    },
    [],
  )
  // expose loader for MessageList scroll-top pagination
  const loadOlderRef = useRef<((sid: string) => Promise<boolean>) | null>(null)
  useEffect(() => {
    const sid = store.activeSessionId
    if (!sid) return
    if (_rehydrateIds.current.has(sid)) return
    _rehydrateIds.current.add(sid)
    // #318 — a session can be DELETED while `sessionLoadTranscript` is in
    // flight. Re-checking existence (not just active id) before every dispatch
    // prevents a stale response from re-creating the row via `session/open`.
    const sessionStillExists = (): boolean =>
      storeRef.current.sessions.some((x) => x.id === sid)
    void (async () => {
      try {
        // #275: guard against stale responses during session switch — only hydrate if this session is still active
        if (storeRef.current.activeSessionId !== sid) {
          _rehydrateIds.current.delete(sid)
          return
        }
        const cur = storeRef.current.sessions.find((x) => x.id === sid)
        // lastPage already in cur.messages (storage cache), keep it as首屏
        // parallel fetch transcript tail + ui-events, then project
        const [tRes, uRes] = await Promise.all([
          (window.api as unknown as { sessionLoadTranscript?: (a: unknown) => Promise<unknown> }).sessionLoadTranscript?.({ sessionId: sid, limit: 50 }) as Promise<unknown>,
          (window.api as unknown as { sessionReadUiEvents?: (a: unknown) => Promise<unknown> }).sessionReadUiEvents?.({ sessionId: sid }) as Promise<unknown>,
        ])
        // A failed transcript load must not lock the session blank forever:
        // clear the rehydrate mark so switching back retries.
        if (
          (tRes && typeof tRes === 'object' && 'ok' in (tRes as Record<string, unknown>) && (tRes as { ok?: unknown }).ok === false) ||
          (uRes && typeof uRes === 'object' && 'ok' in (uRes as Record<string, unknown>) && (uRes as { ok?: unknown }).ok === false)
        ) {
          _rehydrateIds.current.delete(sid)
          return
        }
        const transcript: unknown[] = Array.isArray(tRes) ? (tRes as unknown[]) : ((tRes as { ok?: boolean; value?: { messages?: unknown[] } })?.value?.messages ?? (tRes as { messages?: unknown[] })?.messages ?? (tRes as { value?: unknown[] })?.value ?? [])
        const uiEvents: unknown[] = Array.isArray(uRes) ? (uRes as unknown[]) : ((uRes as { ok?: boolean; value?: { events?: unknown[] } })?.value?.events ?? (uRes as { events?: unknown[] })?.events ?? [])
        // #318 — deleted while the two reads were in flight ⇒ drop the response.
        if (!sessionStillExists()) return
        // pagination meta from tail fetch
        const tVal = (tRes as { ok?: boolean; value?: { hasMore?: boolean; nextBeforeOffset?: number | null } })?.value
        if (tVal) setSessionPagination(sid, { hasMore: !!tVal.hasMore, nextBeforeOffset: tVal.nextBeforeOffset ?? null, loading: false })
        // Context gauge backfill (restart / history open): only fills a session
        // that has no live value yet — a run's own context_usage events win.
        const tUsage = (tRes as { ok?: boolean; value?: { contextUsage?: SessionContextUsage } })?.value
          ?.contextUsage
        if (tUsage && !storeRef.current.sessions.find((x) => x.id === sid)?.contextUsage) {
          rawDispatch({ type: 'session/setContextUsage', sessionId: sid, contextUsage: tUsage })
        }
        const arr = Array.isArray(transcript) ? transcript : []
        const evs = Array.isArray(uiEvents) ? uiEvents : []
        if (!arr.length && !evs.length) return
        const curMsgs0 = storeRef.current.sessions.find((x) => x.id === sid)?.messages ?? []
        // Disk has no transcript yet — a send that died before pi wrote one (model
        // failure, abort). Never wipe the cached page: project the cache itself
        // (which may reattach ui-events, including a synthesized user message).
        if (!arr.length) {
          if (evs.length || curMsgs0.length) {
            const patched = projectSessionView({ transcript: curMsgs0 as unknown[], uiEvents: evs })
              .messages as unknown as Message[]
            if (patched.length) {
              const { rehydrateAction } = await import('./sessionAdopt')
              if (!sessionStillExists()) return
              const act = rehydrateAction(curMsgs0.map((m) => String(m.id)), patched.map((m) => String(m.id)))
              if (act === 'replace')
                rawDispatch({ type: 'session/open', sessionId: sid, messages: patched, activate: false })
            }
          }
          return
        }
        const tSuperseded = (tRes as { ok?: boolean; value?: { superseded?: unknown } })?.value?.superseded
        const projected = projectSessionView({ transcript: arr, uiEvents: evs, superseded: tSuperseded })
        let msgs = projected.messages as unknown as Message[]
        // artifact heuristic still needed (transcript has no artifactIds shape)
        const latest = storeRef.current.sessions.find((x) => x.id === sid)
        if (latest?.artifacts?.length) msgs = attachArtifactsHeuristic(msgs as Message[], latest.artifacts as never) as unknown as typeof msgs
        // title from projection
        if (projected.title && typeof projected.title === 'string') {
          const curTitle = storeRef.current.sessions.find((x) => x.id === sid)?.title
          if (curTitle !== projected.title) rawDispatch({ type: 'session/rename', sessionId: sid, title: projected.title })
        }
        // 仅当投影与当前不同、且不会让已加载窗口缩水时覆盖（避免抖动与丢内容）
        const curMsgs = storeRef.current.sessions.find((x) => x.id === sid)?.messages ?? []
        const { rehydrateAction } = await import('./sessionAdopt')
        if (!sessionStillExists()) return
        const action = rehydrateAction(curMsgs.map((m) => String(m.id)), msgs.map((m) => String((m as Message).id)), {
          superseded: Array.isArray(tSuperseded) && tSuperseded.length > 0,
        })
        if (action === 'replace')
          rawDispatch({ type: 'session/open', sessionId: sid, messages: msgs as Message[], activate: false })
      } catch {
        _rehydrateIds.current.delete(sid)
      }
    })()
  }, [store.activeSessionId, rehydrateTick])
  // attach loadOlder to window for MessageList
  useEffect(() => {
    loadOlderRef.current = async (sid: string): Promise<boolean> => {
      const cur = paginationRef.current.get(sid)
      if (!cur || !cur.hasMore || cur.loading || cur.nextBeforeOffset == null) return false
      // #275: guard against stale responses during session switch
      if (storeRef.current.activeSessionId !== sid) return false
      setSessionPagination(sid, { ...cur, loading: true })
      try {
        const [tRes, uRes] = await Promise.all([
          (window.api as unknown as { sessionLoadTranscript?: (a: unknown) => Promise<unknown> }).sessionLoadTranscript?.({ sessionId: sid, limit: 50, beforeOffset: cur.nextBeforeOffset }) as Promise<unknown>,
          (window.api as unknown as { sessionReadUiEvents?: (a: unknown) => Promise<unknown> }).sessionReadUiEvents?.({ sessionId: sid }) as Promise<unknown>,
        ])
        const transcript: unknown[] = Array.isArray(tRes) ? (tRes as unknown[]) : ((tRes as { ok?: boolean; value?: { messages?: unknown[] } })?.value?.messages ?? [])
        const uiEvents: unknown[] = Array.isArray(uRes) ? (uRes as unknown[]) : ((uRes as { ok?: boolean; value?: { events?: unknown[] } })?.value?.events ?? [])
        // #318 — the session may have been deleted while the page was loading.
        if (!storeRef.current.sessions.some((x) => x.id === sid)) return false
        const tVal = (tRes as { ok?: boolean; value?: { hasMore?: boolean; nextBeforeOffset?: number | null } })?.value
        if (tVal) setSessionPagination(sid, { hasMore: !!tVal.hasMore, nextBeforeOffset: tVal.nextBeforeOffset ?? null, loading: false })
        else setSessionPagination(sid, { ...cur, loading: false })
        const arr = Array.isArray(transcript) ? transcript : []
        if (!arr.length) return false
        // project only the page slice vs full ui-events — old pages need same ui patch
        const evs = Array.isArray(uiEvents) ? uiEvents : []
        const oSuperseded = (tRes as { ok?: boolean; value?: { superseded?: unknown } })?.value?.superseded
        const projected = projectSessionView({ transcript: arr, uiEvents: evs, superseded: oSuperseded })
        const older = projected.messages as unknown as Message[]
        if (!older.length) return false
        rawDispatch({ type: 'message/prependOlder', sessionId: sid, messages: older })
        return true
      } catch {
        setSessionPagination(sid, { ...cur, loading: false })
        return false
      }
    }
    ;(window as unknown as { __fatiaoLoadOlder?: (sid: string) => Promise<boolean> }).__fatiaoLoadOlder = (sid: string) => loadOlderRef.current!(sid)
    return () => { delete (window as unknown as { __fatiaoLoadOlder?: unknown }).__fatiaoLoadOlder }
  }, [])
  // F4 migration: once per mount, rescue old localStorage fat messages → ui-events (幂等)
  const migratedRef = useRef(false)
  useEffect(() => {
    if (migratedRef.current) return
    migratedRef.current = true
    void (async () => {
      try {
        // check if any session needs rescue: has attachments/artifactIds/thinkingCollapsed not yet in ui-events
        // also try offline dump tmp_stubs/rescued-fatiao.sessions.json is not available at runtime — skip
        // best-effort: iterate current store sessions and push their rich fields
        for (const s of storeRef.current.sessions) {
          for (const m of s.messages) {
            const patch: Record<string, unknown> = {}
            if (m.attachments?.length) patch.attachments = m.attachments
            if (m.artifactIds?.length) patch.artifactIds = m.artifactIds
            if (typeof m.thinkingCollapsed === 'boolean') patch.thinkingCollapsed = m.thinkingCollapsed
            if (!Object.keys(patch).length) continue
            const loc = locatorForMessage(m)
            if (loc) patch.__loc = loc
            queueUiEvent(s.id, 'msg', m.id, patch)
          }
        }
      } catch {}
    })()
  }, [])

  const hasOlderMessages = useCallback(
    (sessionId: string): boolean => paginationState[sessionId]?.hasMore === true,
    [paginationState],
  )
  const loadingOlderMessages = useCallback(
    (sessionId: string): boolean => paginationState[sessionId]?.loading === true,
    [paginationState],
  )
  const loadOlderMessages = useCallback(
    (sessionId: string): Promise<boolean> =>
      loadOlderRef.current ? loadOlderRef.current(sessionId) : Promise.resolve(false),
    [],
  )

  const contextValue = useMemo(
    () => ({
      store,
      dispatch,
      proactiveUnread,
      markProactiveRead,
      hasOlderMessages,
      loadingOlderMessages,
      loadOlderMessages,
    }),
    [
      store,
      dispatch,
      proactiveUnread,
      markProactiveRead,
      hasOlderMessages,
      loadingOlderMessages,
      loadOlderMessages,
    ],
  )

  return (
    <SessionContext.Provider value={contextValue}>
      {children}
    </SessionContext.Provider>
  )
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within SessionProvider')
  return ctx
}
