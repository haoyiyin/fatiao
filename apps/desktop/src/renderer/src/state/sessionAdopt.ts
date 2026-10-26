export function isProjectSelectionLocked(session: { firstMessageAt?: number; messages?: readonly { role: string }[] } | null | undefined): boolean {
  return !!session && (!!session.firstMessageAt || (session.messages ?? []).some((message) => message.role === 'user'))
}

export function projectSelectValue(projectPath?: string | null): string {
  return projectPath ?? ''
}

/**
 * Send-time project binding gate: only a session that is not materialized on
 * disk yet (`sessionDir`) may bind a project. Do NOT test messages — runOne
 * appends the optimistic user bubble before the first ensureDir, so "has a user
 * message" is already true by the time the run preflight reads it (React
 * re-render during `await prevFire`), which silently dropped the project.
 */
export function shouldBindProjectPath(
  session: { sessionDir?: string | null } | null | undefined,
  requested?: string | null,
): string | undefined {
  return !session?.sessionDir && requested ? requested : undefined
}

export interface AdoptIndexEntry {
  sessionId: string
  relativeDir?: string
  createdAt?: number
  folderName?: string
  createdDate?: string
  /** First user message excerpt (index title) — the history label. */
  title?: string
  /** When the first user message was sent (display/sort time). */
  firstMessageAt?: number
  projectPath?: string
  /**
   * Tooling-only materialization (main/session/store.ts `SessionIndexEntry.draft`).
   * Written when something that is NOT the user needed a folder (the todo pack's
   * mount-time `ensureSessionDir({sessionId})`, ingest, upload target, subagent).
   * Such a row is never history: adopt must skip it (QA-1026 §1).
   */
  draft?: boolean
}

/**
 * Legacy scheduler sessions (`auto_sess_*`) are never adopted into the task
 * list (old automation history lived in a panel). Automation plugin runs
 * (`plugin_sess_*`) ARE adopted on purpose — the left task list is where they
 * are surfaced after a restart — so this predicate stays auto-only.
 */
export function isAutoSessionId(id: string): boolean {
  return typeof id === 'string' && id.startsWith('auto_sess_')
}

/** Title/time an adopted index entry contributes to the renderer session. */
export interface AdoptOpen {
  title: string
  createdAt?: number
  projectPath?: string
}

/**
 * History row = a session the user actually sent something in (disk identity
 * from the first send, or at least one message). A pristine "新建任务"
 * placeholder — attach-only, never sent — must not appear in the list.
 *
 * `draft` is the explicit tooling-materialization flag from the index
 * (main/session/store.ts): a folder was created because a pack needed a place
 * to write, not because the user sent anything. Such a row is NEVER history,
 * whatever disk identity it carries — that is the whole point of the marker
 * (QA-1026 §1: `+` must not add a "New chat" row just because the todo pack
 * materialized the folder).
 */
export function isHistoryRow(s: {
  sessionDir?: string | null
  folderName?: string | null
  messages?: readonly unknown[]
  draft?: boolean | null
} | null | undefined): boolean {
  if (!s || typeof s !== 'object') return false
  if (s.draft === true) return false
  if (s.sessionDir || s.folderName) return true
  return Array.isArray(s.messages) ? s.messages.length > 0 : false
}

/**
 * Rehydrate decision: disk projection vs the already-loaded cache page.
 * `keep` when disk has nothing to say (empty projection) or when it would
 * SHRINK the loaded window — a transcript that lags behind the cache (send that
 * died before pi wrote one) must never wipe what the user can see.
 *
 * `superseded` lifts the shrink guard for exactly one reason: the loader saw
 * turns pi logged on a branch the leaf pointer moved past (edit-and-rerun), so a
 * shorter projection is the CORRECT answer — the cached rows it drops are the
 * abandoned branch (#88: the edited-away turn came back after a reload).
 */
export function rehydrateAction(
  cachedIds: readonly string[],
  projectedIds: readonly string[],
  opts?: { superseded?: boolean },
): 'replace' | 'keep' {
  if (projectedIds.length === 0) return 'keep'
  if (projectedIds.length < cachedIds.length) return opts?.superseded ? 'replace' : 'keep'
  const same = cachedIds.length === projectedIds.length && cachedIds.every((id, i) => id === projectedIds[i])
  return same ? 'keep' : 'replace'
}

/**
 * Map an index entry onto the session the renderer opens.
 * Title comes from the index (stamped on the first send); a bare folder name
 * (raw digits like 20260913224422) is never used unless it is the legacy short
 * form. Time is the first-message time, so the sidebar does not show the
 * restart moment.
 */
export function adoptEntryToOpen(e: AdoptIndexEntry): AdoptOpen {
  const idxTitle = typeof e.title === 'string' ? e.title.trim() : ''
  const folder = typeof e.folderName === 'string' ? e.folderName : ''
  const title = idxTitle || (folder && folder.length <= 8 ? folder : String(e.sessionId ?? '').slice(0, 8))
  const createdAt =
    typeof e.firstMessageAt === 'number'
      ? e.firstMessageAt
      : typeof e.createdAt === 'number'
        ? e.createdAt
        : undefined
  return {
    title,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(typeof e.projectPath === 'string' ? { projectPath: e.projectPath } : {}),
  }
}

/**
 * Pure adopt decision — which index entries should be copied into renderer list.
 * Inputs are all trusted strings; invalid ids are skipped (never crash).
 * Order = input order (stable). Caller may sort by createdAt if needed.
 *
 * A `draft` entry (tooling-only materialization) is never adopted: it has no
 * history title, and adopting it would recreate the exact "clicking + adds an
 * empty `New chat` row" bug on every boot (QA-1026 §1). The main store already
 * hides drafts from `listIndexEntries()`; this second gate keeps the rule even
 * if a future caller hands the raw index over.
 */
export function computeAdoptEntries(
  localIds: ReadonlySet<string>,
  indexEntries: readonly AdoptIndexEntry[] | null | undefined,
  deletedIds: ReadonlySet<string> | null | undefined,
): AdoptIndexEntry[] {
  if (!Array.isArray(indexEntries) || indexEntries.length === 0) return []
  const deleted = deletedIds ?? new Set<string>()
  const out: AdoptIndexEntry[] = []
  const seen = new Set<string>()
  for (const e of indexEntries) {
    if (!e || typeof e !== 'object') continue
    const id = (e as AdoptIndexEntry).sessionId
    if (typeof id !== 'string' || id.length === 0) continue
    if (seen.has(id)) continue
    seen.add(id)
    if ((e as AdoptIndexEntry).draft === true) continue
    if (localIds.has(id)) continue
    if (deleted.has(id)) continue
    if (isAutoSessionId(id)) continue
    out.push(e as AdoptIndexEntry)
  }
  return out
}

/**
 * Collapse rows that repeat the same session id, keeping the FIRST occurrence:
 * session creates prepend, so the first row is the freshest one. Reachable
 * duplicates existed for real (issue #6): a `session:changed` /
 * `artifact:changed` self-heal create raced the authoritative create from
 * `NewTaskPage.handleAttach`, the same id landed in the list 2-3 times and
 * `localStorage` then persisted the duplicates across restarts. Also used on
 * boot so an already-poisoned cache heals without a manual reset.
 */
export function dedupeSessionRows<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    out.push(row)
  }
  return out.length === rows.length ? (rows as T[]) : out
}
