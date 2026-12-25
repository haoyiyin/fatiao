import { randomUUID, createHash } from 'crypto'
import { join, resolve, relative, isAbsolute, basename, sep } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync, readdirSync, statSync, copyFileSync, unlinkSync, lstatSync } from 'fs'
import {
  dateStampLocal,
  sessionFolderName,
  allocateFolder,
  assertSafeSessionId,
  botIdFromMainChatId,
  isMainChatId,
} from './paths'
import { DEFAULT_BOT_ID } from '../bots/types'
import {
  LEGACY_SUBAGENT_STATE_FILE,
  LEGACY_TRANSCRIPTS_DIR,
  SUBAGENT_STATE_FILE,
  TRANSCRIPTS_DIR,
  removeRelocatedArtifacts,
  resolveTranscriptDir,
} from './sessionLayout'

/**
 * 主 chat 的固定 sessionId（与 renderer `state/mainChat.ts` 的 MAIN_CHAT_ID 同值，
 * `mainChatDir.selfcheck.mjs` 断言二者相等）。
 */
export const MAIN_CHAT_SESSION_ID = 'main'
/** 主 chat 在 sessions/ 下的固定目录名 —— 不按时间戳分配（用户决定 2026-10-29）。 */
export const MAIN_CHAT_FOLDER_NAME = 'main'

/**
 * 变异开关（自检用）：`FATIAO_MAINCHAT_DIR_MUT=no-exempt` ⇒ 跳过三处主会话清理
 * 豁免（等价旧行为）。`mainChatDir.selfcheck.mjs` 用它证明豁免是 load-bearing。
 */
const MAIN_CHAT_PRUNE_EXEMPTION_DISABLED = process.env.FATIAO_MAINCHAT_DIR_MUT === 'no-exempt'

/** Reject paths that escape root (poisoned index relativeDir). */
function assertPathInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) throw new Error('Path escapes session root')
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escapes session root')
  }
  return abs
}

/**
 * Validate a caller-supplied project folder. Must be an absolute path, must not
 * contain `..` traversal segments, and the resolved path must be (or become) a
 * real directory — a regular file at that path is rejected. Returns the
 * normalized absolute path; creates the folder when missing.
 */
function normalizeProjectPath(input: string): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('Invalid projectPath')
  }
  if (!isAbsolute(input)) throw new Error('projectPath must be absolute')
  const parts = input.replace(/\\/g, '/').split('/').filter((p) => p.length > 0)
  if (parts.some((p) => p === '..')) throw new Error('projectPath must not contain ..')
  const abs = resolve(input)
  if (existsSync(abs)) {
    if (!statSync(abs).isDirectory()) throw new Error('projectPath is not a directory')
  } else {
    // Missing → create it. A file in the way makes mkdirSync throw (ENOTDIR/EEXIST).
    mkdirSync(abs, { recursive: true })
  }
  return abs
}

/** relativeDir is under dataRoot/sessions only (no .. / absolute). */
function resolveSessionDirAbs(relativeDir: string): string {
  if (typeof relativeDir !== 'string' || !relativeDir) {
    throw new Error('Invalid relativeDir')
  }
  const norm = relativeDir.replace(/\\/g, '/')
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw new Error('Invalid relativeDir')
  }
  const parts = norm.split('/').filter((p) => p.length > 0)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new Error('Invalid relativeDir')
  }
  const root = sessionsDir()
  return assertPathInside(resolve(root, ...parts), root)
}

/**
 * Session storage dir for an index entry: the dataRoot/sessions folder that owns
 * its transcripts, ui-events and uploads. `entry.projectPath` is only the agent's
 * cwd — never this directory (mainstream layout: agent state lives in the user
 * data dir, the user's project stays clean).
 */
function resolveEntryDirAbs(entry: Pick<SessionIndexEntry, 'relativeDir'>): string {
  // Legacy project-bound shape (the first project-folder build stored the whole
  // session inside the project): relativeDir held the absolute project path.
  // Keep reading those entries so pre-change sessions keep working — new ones
  // always store a sessions-relative path.
  if (isAbsolute(entry.relativeDir)) return resolve(entry.relativeDir)
  return resolveSessionDirAbs(entry.relativeDir)
}

/** Readable, collision-free group folder for a project's sessions. */
function projectGroupName(projectAbs: string): string {
  const base = (basename(projectAbs) || 'project')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 40) || 'project'
  const hash = createHash('sha1').update(projectAbs).digest('hex').slice(0, 8)
  return `${base}-${hash}`
}

// ── Types ──

export interface SessionIndexEntry {
  sessionId: string
  /**
   * Relative to dataRoot/sessions/, e.g. "20260805/143052" (legacy may still be
   * Chinese short name). Project-bound sessions store their absolute folder here
   * as a sentinel — never resolve it directly; go through `projectPath`.
   */
  relativeDir: string
  /**
   * Absolute, normalized project folder this session is bound to. Omitted
   * entirely for normal sessions. Fixed at the first materializing call.
   */
  projectPath?: string
  createdDate: string
  folderName: string
  createdAt: number
  /**
   * First user message excerpt — the session's history title. Written on the
   * first send (`ensureSessionDir(sessionId, firstMessage)`); absent means the
   * session never received a message (attach-only / abandoned placeholder).
   */
  title?: string
  /** When the first user message was sent. Display time; falls back to createdAt. */
  firstMessageAt?: number
  /**
   * Tooling-only materialization marker (attach-before-send).
   *
   * A folder + index row is sometimes created by something that is NOT the user:
   * the todo pack's UI occupant calls `ensureSessionDir({sessionId})` on mount
   * (resources/plugins/todo/todo-store.js), and so do `ingest.ts`,
   * `uploadTarget.ts` and `subagent/backend.js`. They only need a directory to
   * write their own file into; the call carries no firstMessage, so the entry has
   * no history title. Those rows must never look like user history: a draft row
   * is hidden from `listIndexEntries()` (and therefore from adopt + the sidebar)
   * and is swept by `pruneEmptySessions()` once it is older than
   * PRUNE_MIN_AGE_MS — exactly like a never-sent session.
   *
   * Cleared (deleted, not set to false) by the first materializing call that
   * carries a firstMessage (`backfillIndexTitle`), by a transcript-derived title,
   * and by `setSessionTitle` — those are the moments the row becomes history.
   */
  draft?: true
  /**
   * #249 — which bot owns this session. Absent on every pre-#249 row, which is
   * `default` by definition (`sessionBotId`), so a legacy index reads back with
   * zero data loss and nothing is rewritten on upgrade.
   */
  botId?: string
  /**
   * Per-session explicit model pick from the composer. Persisted so external
   * channel runs (QQ / WeChat / Telegram / Signal) honour the same model the
   * user selected in the desktop chat, not just the bot default / global last.
   * Cleared by deleting the field (never written as null).
   */
  modelOverride?: { providerId: string; modelId: string }
}

// ── Index ──

const INDEX_VERSION = 1

interface SessionIndex {
  version: number
  items: SessionIndexEntry[]
  /** Tombstoned sessionIds — deleted sessions must never be resurrected (delete is final). */
  deleted: string[]
}

// ── Internal state ──

let dataRoot: string | null = null

/**
 * Set the sessions dataRoot and run startup reconciliation. Returns the
 * sessionIds of ghost entries dropped (folders no longer exist on disk) so the
 * broadcast layer (sessionIpc.ts) can tell the renderer to prune them from its
 * own localStorage list. Idempotent and fail-safe.
 */
export function setSessionsDataRoot(root: string): string[] {
  dataRoot = root
  const dropped = reconcileIndex().droppedIds
  // Empty-session hygiene: never-sent sessions (attach-only placeholders, legacy
  // rows) must not survive a restart as history entries. These sweeps load the
  // index strictly (a corrupt/locked index must never look like "no entries");
  // a failure here must not abort startup — reconcileIndex() above already
  // stayed fail-safe and left the corrupt index bytes untouched.
  let pruned: string[] = []
  try {
    pruned = pruneEmptySessions().pruned
    pruneStagingDirs()
    pruneOrphanSessionDirs()
  } catch {
    // corrupt/unreadable index → skip destructive boot sweeps, keep startup alive
  }
  return [...dropped, ...pruned]
}

export function getSessionsDataRoot(): string {
  return ensureDataRoot()
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Sessions dataRoot not initialized')
  return dataRoot
}

function sessionsDir(): string {
  return join(ensureDataRoot(), 'sessions')
}

function indexPath(): string {
  return join(sessionsDir(), 'index.json')
}

// ── Index helpers ──

const LOAD_INDEX_RETRY_MS = [5, 15, 30]

function loadIndex(): SessionIndex {
  // Transient Windows locks (Defender / AV scanning index.json) get a brief
  // bounded retry. Only ENOENT means "fresh empty index": any other persistent
  // read/parse failure THROWS so a later saveIndex() can never wipe a readable
  // sessions index down to {items:[],deleted:[]} (silent session loss).
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fp = indexPath()
      const raw = readFileSync(fp, 'utf-8')
      const json = JSON.parse(raw)
      return {
        version: json.version ?? INDEX_VERSION,
        items: Array.isArray(json.items) ? json.items : [],
        deleted: Array.isArray(json.deleted) ? json.deleted : [],
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { version: INDEX_VERSION, items: [], deleted: [] }
      if ((error as Error)?.message === 'Sessions dataRoot not initialized') {
        return { version: INDEX_VERSION, items: [], deleted: [] }
      }
      const delay = LOAD_INDEX_RETRY_MS[attempt]
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && delay !== undefined) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
        continue
      }
      throw error
    }
  }
}

/**
 * Fail-safe read for pure read-only queries and startup reconciliation: a
 * corrupt or unreadable index reads as empty instead of throwing. NEVER use on
 * a read-modify-write path — saveIndex() would wipe the real index with empty
 * data. Strict `loadIndex()` stays the rule for every write path.
 */
function loadIndexOrEmpty(): SessionIndex {
  try {
    return loadIndex()
  } catch {
    return { version: INDEX_VERSION, items: [], deleted: [] }
  }
}

/** crash-atomic: unique same-dir tmp + bounded retry for Windows reader locks. */
let atomicWriteCounter = 0
const RENAME_BACKOFF_MS = [5, 10, 20, 40]

function atomicWriteFileSync(target: string, data: string): void {
  const tmp = `${target}.tmp-${process.pid}-${++atomicWriteCounter}`
  writeFileSync(tmp, data, 'utf-8')
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, target)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const delay = RENAME_BACKOFF_MS[attempt]
        if ((code !== 'EPERM' && code !== 'EBUSY') || delay === undefined) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      }
    }
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* best-effort cleanup */ }
    throw error
  }
}

function saveIndex(idx: SessionIndex): void {
  const dir = sessionsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  atomicWriteFileSync(indexPath(), JSON.stringify(idx, null, 2))
}

function appendIndexEntry(entry: SessionIndexEntry): void {
  const idx = loadIndex()
  idx.items.push(entry)
  saveIndex(idx)
}

/** Atomically drop the entry and record the tombstone in a single save (crash-safe). */
function markDeleted(sessionId: string): void {
  const idx = loadIndex()
  idx.items = idx.items.filter((it) => it.sessionId !== sessionId)
  const deleted = new Set(idx.deleted ?? [])
  deleted.add(sessionId)
  idx.deleted = [...deleted]
  saveIndex(idx)
}

/** Drop the row WITHOUT a tombstone — the id stays reusable (#249 bot cascade). */
function dropIndexEntry(sessionId: string): void {
  const idx = loadIndex()
  const items = idx.items.filter((it) => it.sessionId !== sessionId)
  if (items.length === idx.items.length) return
  saveIndex({ ...idx, items })
}

// ── Empty-session hygiene (title / transcript probes + prune) ──

/** Files that may sit in a never-sent session folder without making it "contentful". */
const EMPTY_SESSION_ALLOWED = new Set([
  // Current names + the legacy ones: a folder written before the rename still
  // counts as empty (nothing else in it) and gets pruned the same way.
  TRANSCRIPTS_DIR,
  SUBAGENT_STATE_FILE,
  LEGACY_TRANSCRIPTS_DIR,
  LEGACY_SUBAGENT_STATE_FILE,
  'todo-state.json',
  'ui-events.jsonl',
])
/** Never prune a folder younger than this — a first run may still be starting. */
const PRUNE_MIN_AGE_MS = 10 * 60 * 1000

/** Title excerpt from user text: single line, trimmed, 60 chars max (was: folderName digits). */
export function sessionTitleFrom(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const t = text.replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  return t.slice(0, 60)
}

/** Index fields stamped on the first send: title + display time (no-op when empty). */
function titleFields(firstMessage?: string): { title?: string; firstMessageAt?: number } {
  const title = sessionTitleFrom(firstMessage)
  if (!title) return {}
  return { title, firstMessageAt: Date.now() }
}

/**
 * Fields for a brand-new index entry: a titled first send, or a tooling draft.
 *
 * The two are mutually exclusive by construction — `ensureSessionDir` with no
 * firstMessage cannot invent a title, so such an entry is marked `draft: true`
 * and stays out of history until the real send arrives (item 1 of the QA-1026
 * §1 plan: "materialized for tooling" vs "user history").
 */
function newEntryFields(firstMessage?: string): Pick<SessionIndexEntry, 'title' | 'firstMessageAt' | 'draft'> {
  const stamped = titleFields(firstMessage)
  if (stamped.title) return stamped
  return { draft: true }
}

/**
 * Record the title once, when the first real user message arrives.
 * Attach-only flows call ensureSessionDir with an empty firstMessage — they must
 * not stamp a title (that would make an unsent session look like history).
 */
function backfillIndexTitle(sessionId: string, firstMessage?: string): void {
  const title = sessionTitleFrom(firstMessage)
  if (!title) return
  try {
    const idx = loadIndex()
    const item = idx.items.find((it) => it.sessionId === sessionId)
    if (!item) return
    let changed = false
    // Title is write-once (a rename never loses to a later send) …
    if (!item.title) {
      item.title = title
      item.firstMessageAt = Date.now()
      changed = true
    }
    // … but the draft marker is always dropped here: this IS the first-send path
    // (the attach-only call has no firstMessage and returns above), so the row
    // is history from now on.
    if (item.draft) {
      delete item.draft
      changed = true
    }
    if (changed) saveIndex(idx)
  } catch {
    // best-effort cache write; listIndexEntries also derives titles from transcripts
  }
}

/** Transcript dir of a session folder: new name first, legacy name as fallback. */
function transcriptDir(entry: Pick<SessionIndexEntry, 'relativeDir' | 'projectPath'>): string {
  return resolveTranscriptDir(resolveEntryDirAbs(entry))
}

function transcriptFiles(entry: Pick<SessionIndexEntry, 'relativeDir' | 'projectPath'>): string[] {
  try {
    const dir = transcriptDir(entry)
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
  } catch {
    return []
  }
}

/** True when the session folder holds at least one transcript (= it ran). */
function sessionHasTranscript(entry: Pick<SessionIndexEntry, 'relativeDir' | 'projectPath'>): boolean {
  return transcriptFiles(entry).length > 0
}

/** First user message in the transcript → { title, ts }, or null. */
function firstUserMessageTitle(entry: Pick<SessionIndexEntry, 'relativeDir' | 'projectPath'>): { title: string; ts?: number } | null {
  try {
    const ps = transcriptDir(entry)
    for (const f of transcriptFiles(entry)) {
      const lines = readFileSync(join(ps, f), 'utf-8').split('\n')
      for (const line of lines) {
        if (!line.trim()) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        const rec = parsed as { message?: { role?: string; content?: unknown }; role?: string; content?: unknown; timestamp?: unknown }
        const msg = (rec.message ?? rec) as { role?: string; content?: unknown }
        if (!msg || msg.role !== 'user') continue
        const raw = msg.content
        const text =
          typeof raw === 'string'
            ? raw
            : Array.isArray(raw)
              ? raw
                  .filter((c) => (c as { type?: string })?.type === 'text')
                  .map((c) => String((c as { text?: string }).text ?? ''))
                  .join(' ')
              : ''
        const title = sessionTitleFrom(text)
        if (!title) continue
        const parsedTs = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN
        return { title, ts: Number.isFinite(parsedTs) ? parsedTs : undefined }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Drop never-sent sessions from the index (folder deleted too) and tombstone
 * them so nothing can resurrect them. A session is "never sent" when it has no
 * title (first message) AND no transcript, its folder holds only known-empty
 * entries, and it is older than PRUNE_MIN_AGE_MS.
 */
// ── Attach-before-send staging (.staging/<sessionId>/uploads/<name>) ──

/**
 * Files attached before the first message live here, NOT in a session folder —
 * the session folder (and its history row) only comes into being on the first
 * send. The layout mirrors the real session folder (`uploads/<name>`), so the
 * move preserves every artifact path. Staging dirs are never user-visible
 * history: they are pruned on boot once abandoned.
 */
const STAGING_DIRNAME = '.staging'

export function sessionStagingRootAbs(sessionId: string): string {
  return join(sessionsDir(), STAGING_DIRNAME, assertSafeSessionId(sessionId))
}

/** Ensure `<staging>/uploads` exists and return the absolute dir for new files. */
export function ensureSessionStagingUploadsDir(sessionId: string): string {
  const dir = join(sessionStagingRootAbs(sessionId), 'uploads')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Move staged uploads into the real session folder. Names keep their
 * `uploads/<name>` relative path; a collision (only possible when the same name
 * is already in the session folder) renames the moved file.
 */
export function moveStagedUploads(sessionId: string, sessionDirAbs: string): { moved: string[] } {
  const root = sessionStagingRootAbs(sessionId)
  const staged = join(root, 'uploads')
  if (!existsSync(staged)) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    return { moved: [] }
  }
  const dest = join(sessionDirAbs, 'uploads')
  mkdirSync(dest, { recursive: true })
  const moved: string[] = []
  for (const name of readdirSync(staged)) {
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue
    const from = join(staged, name)
    try { if (!statSync(from).isFile()) continue } catch { continue }
    let target = join(dest, name)
    if (existsSync(target)) {
      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
      const ext = dot > 0 ? name.slice(dot) : ''
      let n = 1
      while (existsSync(join(dest, `${stem}_${n}${ext}`))) n += 1
      target = join(dest, `${stem}_${n}${ext}`)
    }
    try { renameSync(from, target) } catch { copyFileSync(from, target); unlinkSync(from) }
    moved.push(basename(target))
  }
  try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  return { moved }
}

/** Drop a session's staging dir (delete). */
/**
 * Delete staged upload copies no live chip references. Called right BEFORE the
 * file picker opens: the picker renames on collision (`name_1.ext`), so a copy
 * left behind by a removal whose change event never fired made names alternate
 * forever. Doing it here is event-independent — whatever the composer currently
 * holds wins, everything else in the draft's staging dir goes.
 *
 * Only the draft's staging dir is touched; session-folder copies are handled by
 * `dropStagedUpload` (a sent attachment's file must never be swept).
 */
export function pruneStagedUploads(sessionId: string, keep: string[]): { removed: string[] } {
  const safe = assertSafeSessionId(sessionId)
  const dir = join(sessionStagingRootAbs(safe), 'uploads')
  if (!existsSync(dir)) return { removed: [] }
  const keepSet = new Set(keep)
  const removed: string[] = []
  for (const name of readdirSync(dir)) {
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue
    if (keepSet.has(`uploads/${name}`)) continue
    try {
      const abs = join(dir, name)
      if (!statSync(abs).isFile()) continue
      unlinkSync(abs)
      removed.push(`uploads/${name}`)
    } catch { /* best-effort */ }
  }
  return { removed }
}

export function deleteSessionStaging(sessionId: string): void {
  try { rmSync(sessionStagingRootAbs(sessionId), { recursive: true, force: true }) } catch { /* ignore */ }
}

/**
 * Drop ONE upload copy of a chip the composer no longer holds — the picker wrote
 * a copy (staging for an unsent draft, the session's `uploads/` once the session
 * has a folder) and removing the chip used to leave it behind, so re-attaching
 * the same name silently became `name_1.ext`.
 *
 * Safety does NOT key off the index entry: `session:create` runs as soon as the
 * composer opens, so that would refuse every normal draft (the bug this fixes).
 * It rests on: only a bare `uploads/<name>` is accepted (no separators, no
 * traversal), each upload gets a unique path so no message can reference the file
 * being removed, and the renderer never calls this while `send()` clears the box
 * (those copies must survive the move into the session folder).
 *
 * EVERY copy is removed: a draft keeps one in `.staging/<id>/uploads/` and the
 * session folder gets another once the session exists (upload target + the
 * `ensureSessionDir` heal move), so stopping at the first hit left a twin behind —
 * which is what made the picker alternate between `name.ext` and `name_1.ext`.
 */
export function dropStagedUpload(sessionId: string, relPath: string): { removed: boolean; reason?: string } {
  const safe = assertSafeSessionId(sessionId)
  const m = /^uploads\/([^/\\]+)$/.exec(relPath)
  if (!m || m[1] === '.' || m[1] === '..') return { removed: false, reason: 'bad-relpath' }
  const name = m[1]
  const candidates: { abs: string; where: string }[] = [
    { abs: join(sessionStagingRootAbs(safe), 'uploads', name), where: 'staging' },
  ]
  const sessionDir = resolveSessionAbsolutePath(safe)
  if (sessionDir) candidates.push({ abs: join(sessionDir, 'uploads', name), where: 'session' })
  const hits: string[] = []
  for (const { abs, where } of candidates) {
    try {
      if (!existsSync(abs)) continue
      unlinkSync(abs)
      hits.push(where)
    } catch (err) {
      return { removed: hits.length > 0, reason: err instanceof Error ? err.message : 'error' }
    }
  }
  return hits.length > 0 ? { removed: true, reason: hits.join('+') } : { removed: false, reason: 'missing' }
}

/**
 * Boot hygiene for staging dirs: a session that now has an index entry but still
 * has staged files (crash between ensureDir and the move) is healed; a staging
 * dir without an index entry is an abandoned draft and is dropped after the
 * grace window (a draft attached seconds before a restart survives it).
 */export function pruneStagingDirs(now: number = Date.now()): string[] {
  const root = join(sessionsDir(), STAGING_DIRNAME)
  if (!existsSync(root)) return []
  const pruned: string[] = []
  for (const id of readdirSync(root)) {
    const dir = join(root, id)
    try {
      const isDir = statSync(dir).isDirectory()
      if (!isDir) {
        if (now - statSync(dir).mtimeMs > PRUNE_MIN_AGE_MS) rmSync(dir, { recursive: true, force: true })
        continue
      }
      const indexed = getSessionEntry(id)
      if (indexed) {
        // Folder exists but the move never ran → heal now.
        try { moveStagedUploads(id, resolveEntryDirAbs(indexed)) } catch { /* ignore */ }
        continue
      }
      if (now - statSync(dir).mtimeMs > PRUNE_MIN_AGE_MS) {
        rmSync(dir, { recursive: true, force: true })
        pruned.push(id)
      }
    } catch {
      // unsafe dir name / fs error → leave it alone
    }
  }
  return pruned
}

/** True when a folder holds nothing but empty-session remnants (recursively). */
function isEmptySessionShell(dir: string): boolean {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return false
  }
  for (const e of entries) {
    if (EMPTY_SESSION_ALLOWED.has(e)) continue
    // any other entry must itself be an empty shell (legacy date/`<HHmmss>` nesting)
    const p = join(dir, e)
    try {
      if (!statSync(p).isDirectory()) return false
    } catch {
      return false
    }
    if (!isEmptySessionShell(p)) return false
  }
  return true
}

/**
 * Boot hygiene for orphan folders: a session folder the index does not know and
 * that holds nothing but empty-session remnants is a leftover (crash during
 * create, folder from an older build, emptied legacy layout). Real content —
 * uploads, work files, transcripts — always keeps the folder.
 */
export function pruneOrphanSessionDirs(now: number = Date.now()): string[] {
  const root = sessionsDir()
  if (!existsSync(root)) return []
  const items = loadIndex().items
  const indexed = new Set(items.map((it) => it.relativeDir.replace(/\\/g, '/')))
  const pruned: string[] = []
  for (const name of readdirSync(root)) {
    if (name === 'index.json' || name === STAGING_DIRNAME || name === 'steam_autocloud.vdf') continue
    // 主会话目录是用户的持久路径：应用只负责创建和读取，不负责清理（即使 index
    // 行丢了也不当孤儿 —— 用户可能在应用外删它，但清理逻辑不许动它）。
    if (!MAIN_CHAT_PRUNE_EXEMPTION_DISABLED && isMainChatId(name)) continue
    if (indexed.has(name)) continue
    const abs = join(root, name)
    try {
      if (!statSync(abs).isDirectory()) continue
      if (now - statSync(abs).mtimeMs <= PRUNE_MIN_AGE_MS) continue
      // legacy two-level layout: keep the parent while a child is indexed
      const children = readdirSync(abs).map((n) => `${name}/${n}`)
      if (children.some((c) => indexed.has(c))) continue
      if (!isEmptySessionShell(abs)) continue
      rmSync(abs, { recursive: true, force: true })
      pruned.push(name)
    } catch {
      // unsafe name / fs error → leave it alone
    }
  }
  return pruned
}

export function pruneEmptySessions(now: number = Date.now()): { pruned: string[] } {
  const idx = loadIndex()
  if (idx.items.length === 0) return { pruned: [] }
  const pruned: string[] = []
  const keep: SessionIndexEntry[] = []
  for (const it of idx.items) {
    // 主会话目录是用户的持久路径：应用只负责创建和读取，不负责清理（主 chat 行在
    // 首条消息之前既无 title 也无 transcript，不豁免会被这里连行带目录删掉）。
    if (!MAIN_CHAT_PRUNE_EXEMPTION_DISABLED && isMainChatId(it.sessionId)) {
      keep.push(it)
      continue
    }
    let drop = false
    try {
      const tooYoung = typeof it.createdAt !== 'number' || now - it.createdAt <= PRUNE_MIN_AGE_MS
      if (!it.title && !tooYoung) {
        const abs = resolveEntryDirAbs(it)
        // Legacy entries (absolute relativeDir) point into the user's own folder —
        // prune must never reach outside dataRoot/sessions.
        if (existsSync(abs) && abs.startsWith(sessionsDir() + sep)) {
          const entries = readdirSync(abs)
          const onlyKnown = entries.every((e) => EMPTY_SESSION_ALLOWED.has(e))
          const uiEvents = join(abs, 'ui-events.jsonl')
          const uiEmpty = !existsSync(uiEvents) || readFileSync(uiEvents, 'utf-8').trim().length === 0
          if (onlyKnown && !sessionHasTranscript(it) && uiEmpty) {
            rmSync(abs, { recursive: true, force: true })
            // A legacy two-level layout leaves an empty date parent behind —
            // drop it too when it just became empty (never touch a non-empty one).
            try {
              const parent = resolve(abs, '..')
              if (parent !== resolve(sessionsDir()) && readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true })
            } catch { /* parent busy / not inside root → keep */ }
            drop = true
          }
        }
      }
    } catch {
      // poisoned path / fs error → leave it to reconcileIndex
    }
    if (drop) pruned.push(it.sessionId)
    else keep.push(it)
  }
  if (pruned.length) {
    const deleted = new Set(idx.deleted ?? [])
    for (const id of pruned) deleted.add(id)
    saveIndex({ version: idx.version, items: keep, deleted: [...deleted] })
  }
  return { pruned }
}

/**
 * Steady-state draft sweep — the counterpart to the boot-only `pruneEmptySessions`.
 *
 * `pruneEmptySessions` runs once per boot, so before QA-1026 a long-running app
 * accumulated one empty `New chat` row per `+` click forever (the plan's measured
 * `after +#1..#3` growth). `session:listIndex` calls this before answering, which
 * is a cheap idempotent point the renderer already hits on mount / adopt.
 *
 * Two deliberate differences from `pruneEmptySessions`:
 *   · ONLY `draft` entries are considered. A user session that merely lacks a
 *     title yet is never touched here — boot hygiene keeps owning that case.
 *   · It does NOT tombstone. A draft was never a user session, so "delete is
 *     final" does not apply; tombstoning would make the next send under the same
 *     id materialize a DIFFERENT session (ensureSessionDir allocates a fresh id
 *     for a tombstone), stranding the composer's row. Dropping row + folder is
 *     enough: a later ensureSessionDir on the same id simply starts over.
 *
 * Safety: a draft younger than PRUNE_MIN_AGE_MS (or whose folder was written in
 * that window) is left alone, and a draft whose folder holds real content — an
 * upload, a transcript, non-empty ui-events — is kept exactly like the boot path.
 */
export function sweepDraftSessions(now: number = Date.now()): { pruned: string[] } {
  // Cleanup must never abort just because the index is unreadable/corrupt: route
  // the initial read through the non-throwing variant and bail out without any
  // write. Write paths elsewhere stay on strict loadIndex() where throwing is
  // the correct durable behaviour.
  const idx = loadIndexOrEmpty()
  // loadIndexOrEmpty() returned an empty index — either genuinely empty or it
  // could not load cleanly; both mean "no successful read, no write".
  if (idx.items.length === 0) return { pruned: [] }
  const pruned: string[] = []
  const keep: SessionIndexEntry[] = []
  for (const it of idx.items) {
    // 主会话目录是用户的持久路径：应用只负责创建和读取，不负责清理（首条消息之前
    // 主 chat 行是 draft:true，不豁免会被稳态清扫删掉目录）。
    if (!MAIN_CHAT_PRUNE_EXEMPTION_DISABLED && isMainChatId(it.sessionId)) {
      keep.push(it)
      continue
    }
    if (it.draft !== true) {
      keep.push(it)
      continue
    }
    let drop = false
    try {
      const tooYoung = typeof it.createdAt !== 'number' || now - it.createdAt <= PRUNE_MIN_AGE_MS
      if (!tooYoung) {
        const abs = resolveEntryDirAbs(it)
        // Legacy absolute relativeDir entries point into the user's own folder —
        // never reach outside dataRoot/sessions (same jail as the boot prune).
        if (existsSync(abs) && abs.startsWith(sessionsDir() + sep)) {
          const entries = readdirSync(abs)
          const onlyKnown = entries.every((e) => EMPTY_SESSION_ALLOWED.has(e))
          const uiEvents = join(abs, 'ui-events.jsonl')
          const uiEmpty = !existsSync(uiEvents) || readFileSync(uiEvents, 'utf-8').trim().length === 0
          if (onlyKnown && !sessionHasTranscript(it) && uiEmpty) {
            rmSync(abs, { recursive: true, force: true })
            try {
              const parent = resolve(abs, '..')
              if (parent !== resolve(sessionsDir()) && readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true })
            } catch { /* parent busy / not inside root → keep */ }
            drop = true
          }
        } else if (!existsSync(abs)) {
          // Folder already gone → the row is a ghost draft; drop the row only.
          drop = true
        }
      }
    } catch {
      // poisoned path / fs error → leave it alone (reconcileIndex owns ghosts)
    }
    if (drop) pruned.push(it.sessionId)
    else keep.push(it)
  }
  if (pruned.length) {
    // No tombstone: the ids stay reusable (see the doc comment above).
    saveIndex({ version: idx.version, items: keep, deleted: idx.deleted ?? [] })
  }
  return { pruned }
}

// ── Public API ──

/**
 * History-shaped fields a `session:changed` broadcast may carry. `relativeDir` /
 * `title` are what the renderer turns into a durable history row: `session/setDir`
 * gives the session disk identity, and `isHistoryRow()` then answers "this is
 * history" for every later render and every reload.
 */
export interface SessionChangedExtra {
  relativeDir?: string
  title?: string
  permissionMode?: { approvals: 'auto' | 'skip' }
  /**
   * #275: this session's transcript grew OUTSIDE a run — a new bot's first
   * greeting is appended 1–5s after `bots:create` already replied, so the
   * renderer had marked the chat "rehydrated" while it was still empty and the
   * greeting never showed up until a restart. The flag asks for one re-read.
   */
  transcriptUpdated?: boolean
}

/**
 * Pure: what a `session:changed` broadcast may still say about a DRAFT entry.
 *
 * `pluginRuntime`'s `ensureSessionDir` host service deliberately broadcasts
 * `{relativeDir, title}` after materializing a session so pack runs (automation
 * jobs, channel inbound) show up live in the left list. For a draft — the todo
 * pack's mount-time `ensureSessionDir({sessionId})`, ingest, upload target,
 * subagent — that broadcast is precisely what minted an empty `New chat` row
 * when the user clicked `+` (QA-1026 §1). The decision lives here (pure, no
 * Electron) and sessionIpc applies it at the single send choke point.
 *
 * `permissionMode` survives (live run state, not history). Non-draft entries and
 * delete broadcasts pass through untouched.
 */
export function historyExtraFor(
  isDraft: boolean,
  deleted: boolean,
  extra: SessionChangedExtra | undefined,
): SessionChangedExtra | undefined {
  if (!extra || deleted || !isDraft) return extra
  // `transcriptUpdated` survives the draft filter on purpose: a bot's main chat
  // IS still a draft when its greeting lands, and the hint only asks the
  // renderer to re-read a chat it already shows — it never mints a row.
  if (extra.transcriptUpdated) {
    return {
      ...(extra.permissionMode ? { permissionMode: extra.permissionMode } : {}),
      transcriptUpdated: true,
    }
  }
  return extra.permissionMode ? { permissionMode: extra.permissionMode } : undefined
}

/** True when this session is currently a tooling-only draft (never sent). */
export function isDraftSession(sessionId: string): boolean {
  try {
    return getSessionEntry(sessionId)?.draft === true
  } catch {
    return false // unknown / poisoned id → never suppress a real broadcast
  }
}

/** Look up an existing session by id. */
/** Absolute session folder under dataRoot/sessions, or null if missing/poisoned. */
export function resolveSessionAbsolutePath(sessionId: string): string | null {
  try {
    const entry = getSessionEntry(sessionId)
    if (!entry) return null
    return resolveEntryDirAbs(entry)
  } catch {
    return null
  }
}

export function getSessionEntry(sessionId: string): SessionIndexEntry | null {
  const safe = assertSafeSessionId(sessionId)
  const idx = loadIndexOrEmpty()
  return idx.items.find((it) => it.sessionId === safe) ?? null
}

/**
 * True when an entry still has a folder on disk (ghost-safe). Project-bound
 * entries always count as existing — a missing project folder must NOT drop the
 * entry (the bound path is still returned; delete is the only exit).
 */
function sessionFolderExists(entry: Pick<SessionIndexEntry, 'relativeDir' | 'projectPath'>): boolean {
  if (entry.projectPath) return true
  try {
    return existsSync(resolveSessionDirAbs(entry.relativeDir))
  } catch {
    return false // poisoned/invalid relativeDir → treated as missing
  }
}

/**
 * Read-only set of session ids whose index entry still has a folder on disk.
 * Used by the mount-time pull reconcile (`session:reconcile`): the renderer
 * sends its list, main answers with the ids from this set so the renderer can
 * prune ghosts without relying on push-broadcast timing. Never mutates disk.
 */
export function listExistingSessionIds(): Set<string> {
  const idx = loadIndex()
  const existing = new Set<string>()
  for (const item of idx.items) {
    // NOTE: drafts are deliberately NOT skipped here. Two reasons:
    //  · this is a read-only "does the folder exist?" probe and a draft's
    //    folder really does exist;
    //  · the renderer sends EVERY in-store id (including the `+` row it is
    //    typing into) and prunes whatever comes back missing — reporting a live
    //    draft missing would delete the row out from under the composer.
    // Draft *visibility* is a different concern, handled at the read surfaces:
    // listIndexEntries() / computeAdoptEntries() / isHistoryRow() / sidebarRows,
    // plus the broadcast gate in sessionIpc.broadcastSessionChanged.
    if (sessionFolderExists(item)) existing.add(item.sessionId)
  }
  return existing
}

export function listIndexEntries(botId?: string): SessionIndexEntry[] {
  const idx = loadIndexOrEmpty()
  let changed = false
  const items = idx.items.map((it) => {
    if (it.title && !it.draft) return it
    // Lazy title backfill for sessions written before titles were indexed:
    // derive from the transcript's first user message and cache it in the index.
    const derived = it.title ? null : firstUserMessageTitle(it)
    if (!derived) return it
    changed = true
    // A transcript IS a send: the row is history from now on, so the draft
    // marker (written by the attach-only materialization) is dropped here too.
    const { draft: _draft, ...rest } = it
    return {
      ...rest,
      title: derived.title,
      ...(derived.ts !== undefined ? { firstMessageAt: derived.ts } : {}),
    }
  })
  if (changed) {
    try {
      saveIndex({ ...idx, items })
    } catch {
      // best-effort cache write; entries below are still correct
    }
  }
  // Hide tooling drafts and never-sent sessions (no title AND no transcript) —
  // they are not history. A draft entry is never surfaced, even if some future
  // caller stamps a title on it without clearing the marker.
  const history = items.filter((it) => !it.draft && (Boolean(it.title) || sessionHasTranscript(it)))
  // #249 — an omitted filter still means "every bot" (every pre-#249 caller).
  return typeof botId === 'string' ? history.filter((it) => sessionBotIdOf(it) === botId) : history
}

/**
 * #249 — the bot that owns a session: the index row's `botId`, else the id shape
 * (`main_<botId>`), else `default`. Works on an entry (no disk read) or on an id
 * (one index load), so both the hot paths and the IPC filters share one rule.
 */
export function sessionBotIdOf(entry: { sessionId: string; botId?: string } | null | undefined): string {
  if (!entry) return DEFAULT_BOT_ID
  return entry.botId ?? botIdFromMainChatId(entry.sessionId) ?? DEFAULT_BOT_ID
}

export function sessionBotId(sessionId: string): string {
  try {
    return sessionBotIdOf(getSessionEntry(sessionId))
  } catch {
    return botIdFromMainChatId(sessionId) ?? DEFAULT_BOT_ID
  }
}

export function listDeletedIds(): Set<string> {
  return new Set(loadIndexOrEmpty().deleted ?? [])
}

/** True when the sessionId has been tombstoned by a previous delete. */
export function isSessionDeleted(sessionId: string): boolean {
  const safe = assertSafeSessionId(sessionId)
  const idx = loadIndexOrEmpty()
  return (idx.deleted ?? []).includes(safe)
}

export interface SetSessionTitleResult {
  changed: boolean
  title: string
  /** The title replaced, when the entry had one (absent for a previously untitled row). */
  previous?: string
}

/**
 * Rewrite the title of an EXISTING session index entry — the write side of the
 * `setSessionTitle` host service. Unlike the first-send backfill this one
 * overwrites, so a pack can keep a session labelled after its source (agent-bot
 * titles channel conversations `<name> · <channel>` and re-asserts on rename).
 *
 * The entry must already exist and must not be tombstoned: unknown / poisoned /
 * deleted ids throw 'session not found' and are NEVER created or resurrected.
 * `title` is collapsed to one line and truncated to 60 chars (same shape as
 * sessionTitleFrom) — a caller's over-long title is not a reason to fail.
 * createdAt / firstMessageAt stay untouched: only the label changes.
 */
export function setSessionTitle(sessionId: string, title: string): SetSessionTitleResult {
  const safe = assertSafeSessionId(sessionId)
  const normalized = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
  if (!normalized) throw new Error('Invalid session title')
  // An unknown id must never materialize an entry (that is ensureSessionDir's
  // job); a tombstoned id is just as gone and must stay gone.
  const idx = loadIndex()
  const item = idx.items.find((it) => it.sessionId === safe)
  if (!item) throw new Error('session not found')
  if ((idx.deleted ?? []).includes(safe)) throw new Error('session not found')
  const previous = item.title
  if (previous === normalized && !item.draft) {
    return { changed: false, title: normalized, ...(previous !== undefined ? { previous } : {}) }
  }
  // Single-item mutation on a freshly loaded index: every other field survives.
  item.title = normalized
  // A pack that names the session is declaring it visible (channel packs title
  // their conversations); that is the same "this row is history" signal as the
  // first send, so the tooling-only draft marker goes away.
  if (item.draft) delete item.draft
  saveIndex(idx)
  return { changed: true, title: normalized, ...(previous !== undefined ? { previous } : {}) }
}

function normalizeModelOverride(value: unknown): { providerId: string; modelId: string } | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as { providerId?: unknown; modelId?: unknown }
  const providerId = typeof rec.providerId === 'string' ? rec.providerId.trim() : ''
  const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : ''
  return providerId && modelId ? { providerId, modelId } : null
}

/** Read a session's persisted modelOverride; invalid/missing/tombstoned ids read as null. */
export function getSessionModelOverride(sessionId: string): { providerId: string; modelId: string } | null {
  try {
    const safe = assertSafeSessionId(sessionId)
    const idx = loadIndexOrEmpty()
    if ((idx.deleted ?? []).includes(safe)) return null
    const item = idx.items.find((it) => it.sessionId === safe)
    if (!item) return null
    return normalizeModelOverride(item.modelOverride)
  } catch {
    return null
  }
}

export interface SetSessionModelOverrideResult {
  changed: boolean
  modelOverride: { providerId: string; modelId: string } | null
}

/**
 * Persist (or clear) a session's explicit modelOverride.
 * - Tombstoned ids never revive.
 * - A null/normalized-empty value only deletes an existing field (never writes null).
 * - An existing entry is updated in place; a missing non-main id is refused without
 *   creating a folder. A missing main-chat id is materialized first.
 */
export function setSessionModelOverride(
  sessionId: string,
  modelOverride: { providerId: string; modelId: string } | null,
): SetSessionModelOverrideResult {
  const safe = assertSafeSessionId(sessionId)
  const normalized = normalizeModelOverride(modelOverride)
  const idx = loadIndex()
  if ((idx.deleted ?? []).includes(safe)) return { changed: false, modelOverride: null }
  let item = idx.items.find((it) => it.sessionId === safe)

  if (!normalized) {
    if (!item || item.modelOverride === undefined) return { changed: false, modelOverride: null }
    delete item.modelOverride
    saveIndex(idx)
    return { changed: true, modelOverride: null }
  }

  if (!item) {
    if (!isMainChatId(safe)) return { changed: false, modelOverride: null }
    ensureSessionDir(safe, undefined, undefined, botIdFromMainChatId(safe) ?? DEFAULT_BOT_ID)
    const fresh = loadIndex()
    item = fresh.items.find((it) => it.sessionId === safe)
    if (!item) return { changed: false, modelOverride: null }
    item.modelOverride = normalized
    saveIndex(fresh)
    return { changed: true, modelOverride: normalized }
  }

  const current = normalizeModelOverride(item.modelOverride)
  if (current && current.providerId === normalized.providerId && current.modelId === normalized.modelId) {
    return { changed: false, modelOverride: normalized }
  }
  item.modelOverride = normalized
  saveIndex(idx)
  return { changed: true, modelOverride: normalized }
}

/**
 * Idempotent: create or retrieve a per-session folder on disk.
 * - sessionId already in index → return existing (mkdir in case dir was lost).
 *   The project binding is fixed at first materialization: a projectPath
 *   argument on a later call is ignored (both when the entry already has one
 *   and when it is a normal sessions/ entry).
 * - sessionId tombstoned → NEVER resurrect it; allocate a fresh sessionId and
 *   return it with `recreated: true` so callers can run visibly without
 *   falling back to the legacy workspace.
 * - projectPath given → the (validated, absolute) project folder IS the session
 *   dir: no `sessions/<date>/<name>` folder is allocated and nothing is created
 *   under dataRoot/sessions for it.
 * - 主 chat (MAIN_CHAT_SESSION_ID) → 固定目录 sessions/main，从不按时间戳分配，
 *   projectPath 参数被忽略（主 chat 永不挂项目）。旧版本留下的时间戳行就地改
 *   指向 sessions/main 并当全新（title/firstMessageAt 清空），旧目录一个字节不动。
 * - Otherwise → sessionFolderName (YYYYMMDDHHmmss) → allocateFolder at
 *   sessionsDir() → mkdir → append index → return.
 * firstMessage → session title (history label) + firstMessageAt, stamped once
 * on the first send; an empty firstMessage (attach-only flow) stamps nothing.
 */
export interface EnsureSessionResult {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
  /** true when the requested id was tombstoned and a fresh id was allocated instead */
  recreated: boolean
}

export function ensureSessionDir(
  sessionId: string,
  firstMessage?: string,
  projectPath?: string,
  /** #249 — owner bot. Omitted ⇒ derived from the id shape (`main_<botId>`) or `default`. */
  botId?: string,
): EnsureSessionResult {
  const safe = assertSafeSessionId(sessionId)
  const resolvedBotId = botId ?? botIdFromMainChatId(safe) ?? DEFAULT_BOT_ID
  // `default` writes no field: a missing `botId` already MEANS default, so an
  // upgraded install's index stays byte-identical.
  const botFields: Pick<SessionIndexEntry, 'botId'> =
    resolvedBotId !== DEFAULT_BOT_ID ? { botId: resolvedBotId } : {}

  // Existing entry → idempotent. A later call with the real first message
  // backfills the title (first ensureDir from an attach-only flow has none).
  const existing = getSessionEntry(safe)

  // 主 chat：固定目录 sessions/<id>（用户决定 2026-10-29；#249 起每个 Bot 一份，
  // `main` 与 `main_<botId>` 都落在自己的 id 上）。墓碑不在此豁免——墓碑的主
  // chat 继续走下面的「分配新 id + recreated:true」语义。
  const isMain = isMainChatId(safe) && !isSessionDeleted(safe)
  if (isMain && existing) {
    const mainAbs = join(sessionsDir(), safe)
    let row = existing
    // 旧版本的时间戳目录：行就地改指向 sessions/<id>，当全新行（旧标题/首句时间
    // 丢弃）。旧目录不 rename、不 rm、不复制 —— 不做数据迁移。
    if (row.relativeDir !== safe) {
      const rewritten: SessionIndexEntry = {
        ...row,
        relativeDir: safe,
        folderName: safe,
        createdDate: dateStampLocal(new Date()),
        createdAt: row.createdAt,
        draft: true,
        ...botFields,
      }
      delete rewritten.title
      delete rewritten.firstMessageAt
      try {
        const idx = loadIndex()
        const at = idx.items.findIndex((it) => it.sessionId === safe)
        if (at >= 0) {
          idx.items[at] = rewritten
          saveIndex(idx)
        }
        row = rewritten
      } catch {
        // best-effort; 原行留着，下次调用重试改指向
      }
    }
    // 目录已在（常见路径）：与普通会话完全相同的后续。
    mkdirSync(mainAbs, { recursive: true })
    backfillIndexTitle(safe, firstMessage)
    try { moveStagedUploads(safe, mainAbs) } catch { /* staging is best-effort */ }
    return {
      sessionId: safe,
      relativeDir: safe,
      createdDate: row.createdDate,
      folderName: safe,
      absolutePath: mainAbs,
      recreated: false,
    }
  }
  // 主 chat 首次：不在这里 append，而是落到下面普通路径的单一 `newEntryFields`
  // 入口，只把文件夹名固定成 main（`allocated` 三元处）。

  if (existing) {
    // Project and bot ownership are fixed at the first MESSAGE, not at first
    // materialization: background readers (the todo pack's state read, warmup,
    // ingest) may create the index entry BEFORE the send's ensureDir carries the
    // user's project / bot — promote that never-used entry instead of silently
    // dropping them. Once the session has a first message / transcript (or
    // already has a botId) the bindings are final.
    const isNeverUsed = !existing.firstMessageAt && !existing.title && !sessionHasTranscript(existing)
    const promoteProject = projectPath !== undefined && !existing.projectPath
    const promoteBot = Boolean(botFields.botId) && !existing.botId
    if (isNeverUsed && (promoteProject || promoteBot)) {
      // Binding = the fields only. The session folder already exists under
      // dataRoot/sessions (a background reader created it); the project folder
      // is the agent's cwd, never the storage dir.
      const promoted: SessionIndexEntry = {
        ...existing,
        ...(promoteProject ? { projectPath: normalizeProjectPath(projectPath!) } : {}),
        ...(promoteBot ? botFields : {}),
      }
      try {
        const idx = loadIndex()
        const at = idx.items.findIndex((it) => it.sessionId === safe)
        if (at >= 0) {
          idx.items[at] = promoted
          saveIndex(idx)
        }
      } catch {
        // best-effort; the original entry stays so the run still starts
      }
      backfillIndexTitle(safe, firstMessage)
      const promotedAbs = resolveEntryDirAbs(promoted)
      try { moveStagedUploads(safe, promotedAbs) } catch { /* staging is best-effort */ }
      return {
        sessionId: safe,
        relativeDir: promoted.relativeDir,
        createdDate: promoted.createdDate,
        folderName: promoted.folderName,
        absolutePath: promotedAbs,
        recreated: false,
      }
    }
    // Already bound (or already used) → later projectPath/botId args are ignored.
    const absPath = resolveEntryDirAbs(existing)
    if (!existsSync(absPath)) mkdirSync(absPath, { recursive: true })
    backfillIndexTitle(safe, firstMessage)
    // Attach-before-send: staged uploads land in the folder by the same relative paths.
    try { moveStagedUploads(safe, absPath) } catch { /* staging is best-effort */ }
    return {
      sessionId: existing.sessionId,
      relativeDir: existing.relativeDir,
      createdDate: existing.createdDate,
      folderName: existing.folderName,
      absolutePath: absPath,
      recreated: false,
    }
  }

  // Tombstoned id → never resurrect. Allocate a fresh session id so the caller
  // still gets a real, visible session (no legacy-workspace fallback).
  if (isSessionDeleted(safe)) {
    const fresh = randomUUID()
    const result = ensureSessionDir(fresh, firstMessage, projectPath, botId)
    return { ...result, recreated: true }
  }

  const now = new Date()
  const createdDate = dateStampLocal(now)
  const folderName = sessionFolderName(now)

  // Project-bound session: the project folder is the agent's cwd; the session
  // folder still lives under dataRoot/sessions, grouped per project so a
  // project's sessions sit together (`<project>-<hash8>/<timestamp>`).
  // 主 chat 永不挂项目 —— projectPath 参数对它一律忽略。
  if (projectPath !== undefined && !isMain) {
    const projectAbs = normalizeProjectPath(projectPath)
    const group = projectGroupName(projectAbs)
    const groupAbs = join(sessionsDir(), group)
    mkdirSync(groupAbs, { recursive: true })
    const allocated = allocateFolder(groupAbs, folderName)
    const sessionDirAbs = join(groupAbs, allocated)
    mkdirSync(sessionDirAbs, { recursive: true })
    const entry: SessionIndexEntry = {
      sessionId: safe,
      relativeDir: `${group}/${allocated}`,
      projectPath: projectAbs,
      createdDate,
      folderName: allocated,
      createdAt: Date.now(),
      ...botFields,
      ...newEntryFields(firstMessage),
    }
    appendIndexEntry(entry)
    // Attach-before-send: staged uploads land in the session folder's uploads/.
    try { moveStagedUploads(safe, sessionDirAbs) } catch { /* staging is best-effort */ }
    return {
      sessionId: safe,
      relativeDir: entry.relativeDir,
      createdDate,
      folderName: allocated,
      absolutePath: sessionDirAbs,
      recreated: false,
    }
  }

  // 主 chat 的目录名固定为它自己的 id，不做时间戳分配（也因此不会撞名、不会 `_2`）。
  const allocated = isMain ? safe : allocateFolder(sessionsDir(), folderName)
  const sessionDirAbs = join(sessionsDir(), allocated)
  mkdirSync(sessionDirAbs, { recursive: true })

  const relativeDir = allocated

  const entry: SessionIndexEntry = {
    sessionId: safe,
    relativeDir,
    createdDate,
    folderName: allocated,
    createdAt: Date.now(),
    ...botFields,
    ...newEntryFields(firstMessage),
  }
  appendIndexEntry(entry)

  // Attach-before-send: staged uploads land in the fresh folder by the same
  // relative paths (`uploads/<name>`) so no artifact path needs rewriting.
  try { moveStagedUploads(safe, sessionDirAbs) } catch { /* staging is best-effort */ }

  return {
    sessionId: safe,
    relativeDir,
    createdDate,
    folderName: allocated,
    absolutePath: sessionDirAbs,
    recreated: false,
  }
}

/**
 * Resolve the cwd for a pi agent session.
 * - project-bound entry → the project folder itself (mkdir if missing; never
 *   falls back to dataRoot/workspace even if the folder was removed)
 * - other index entry → per-session folder under dataRoot/sessions/
 * - no entry (legacy) → shared dataRoot/workspace
 * Always ensures the directory exists.
 */
export function resolveSessionCwd(sessionId: string, dataRoot: string): string {
  const entry = getSessionEntry(sessionId)
  if (entry) {
    if (entry.projectPath) {
      const abs = resolve(entry.projectPath)
      if (!existsSync(abs)) mkdirSync(abs, { recursive: true })
      return abs
    }
    try {
      const abs = resolveSessionDirAbs(entry.relativeDir)
      if (!existsSync(abs)) mkdirSync(abs, { recursive: true })
      return abs
    } catch {
      // poisoned relativeDir → fall through to shared workspace
    }
  }
  // legacy fallback: sessions without index entry share dataRoot/workspace
  const legacy = join(dataRoot, 'workspace')
  if (!existsSync(legacy)) mkdirSync(legacy, { recursive: true })
  return legacy
}

/**
 * Sandbox write roots for a session's worker (the fs-jail allowlist).
 *
 * - Default sessions share ONE sandbox rooted at `dataRoot/sessions`: every
 *   default session can write every other default session's folder (the
 *   shared-sandbox model; a per-session jail made "one sandbox per
 *   conversation", which no mainstream local agent does).
 * - Project-bound sessions keep the project folder as their sandbox (all
 *   sessions of one project share it) plus their own store dir, because pi
 *   transcripts and pack stores (todo/subagent snapshots) write there.
 *
 * Always ensures the returned roots exist.
 */
export function resolveSessionSandboxRoots(sessionId: string, dataRoot: string): string[] {
  const entry = getSessionEntry(sessionId)
  const roots: string[] = []
  if (entry?.projectPath) {
    roots.push(resolveSessionCwd(sessionId, dataRoot))
    const store = resolveSessionAbsolutePath(sessionId)
    // Legacy project entries can resolve the store dir to the project itself.
    if (store && store !== roots[0]) roots.push(store)
  } else {
    // Shared default sandbox: one root for every default session.
    const shared = join(dataRoot, 'sessions')
    roots.push(shared)
    // Legacy entries (no index entry / poisoned relativeDir) run in
    // dataRoot/workspace — keep that shared cwd writable too.
    const cwd = resolveSessionCwd(sessionId, dataRoot)
    const rel = relative(shared, cwd)
    if (rel.startsWith('..') || isAbsolute(rel)) roots.push(cwd)
  }
  for (const root of roots) {
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
  }
  return roots
}

/** Result of a delete: `dirLeftBehind` means an external holder blocked the rmdir. */
export interface DeleteSessionResult {
  removed: boolean
  /** #249 — why a delete was refused (`main-chat` = a bot's permanent context). */
  reason?: 'main-chat' | 'protected-dir'
  relativeDir?: string
  dirLeftBehind?: boolean
  /** fs error code from the failed remove (EPERM / EBUSY / ENOTEMPTY …) */
  removeError?: string
}

/**
 * Remove a session folder for real. On Windows an external holder (Defender
 * scan, Steam Auto-Cloud, a process still exiting) makes the final rmdir fail
 * after its children were already deleted, which used to leave an empty folder
 * behind. Retry, verify, and report the error code instead of swallowing it.
 */
function removeSessionFolder(absPath: string): { gone: boolean; error?: string } {
  const opts = { recursive: true, force: true, maxRetries: 8, retryDelay: 120 } as const
  // A sandbox-relocated session keeps its transcripts/subagents under the
  // app-owned base. Drop those FIRST and unconditionally: the session folder
  // itself may survive this pass (a Windows holder), and by the time a retry
  // runs the marker inside it is already gone — the copy would become an orphan
  // nothing points at any more (measured on the QA box: SESSDIR_GONE +
  // RELOC_STILL, 3/3).
  removeRelocatedArtifacts(absPath)
  if (!existsSync(absPath)) return { gone: true }
  let lastError: string | undefined
  try {
    rmSync(absPath, opts)
  } catch (err) {
    lastError = (err as { code?: string })?.code ?? 'unknown'
  }
  if (!existsSync(absPath)) return { gone: true }
  // One more pass: a just-disposed session releases its handles a beat later.
  try {
    rmSync(absPath, opts)
  } catch (err) {
    lastError = (err as { code?: string })?.code ?? 'unknown'
  }
  return existsSync(absPath) ? { gone: false, ...(lastError ? { error: lastError } : {}) } : { gone: true }
}

/**
 * Background re-attempts for a folder that survived the fast delete path.
 * The blocker is usually outside our process (Defender scan, Steam Auto-Cloud
 * syncing the folder, a child process still exiting), so a few seconds later the
 * remove simply works. The directory is already logically gone (index entry +
 * tombstone), so this only frees bytes; the boot sweep is the last resort.
 */
const pendingDirRemovals = new Map<string, NodeJS.Timeout[]>()

export function scheduleSessionDirCleanup(sessionId: string, relativeDir: string, delaysMs: number[] = [3000, 30000]): void {
  let abs: string
  try {
    abs = resolveSessionDirAbs(relativeDir)
  } catch {
    return
  }
  const existing = pendingDirRemovals.get(sessionId)
  if (existing) for (const t of existing) clearTimeout(t)
  const timers: NodeJS.Timeout[] = []
  for (const delay of delaysMs) {
    const t = setTimeout(() => {
      if (removeSessionFolder(abs).gone) {
        for (const other of timers) clearTimeout(other)
        pendingDirRemovals.delete(sessionId)
      }
    }, delay)
    // Never keep the process alive for cleanup work.
    ;(t as { unref?: () => void }).unref?.()
    timers.push(t)
  }
  pendingDirRemovals.set(sessionId, timers)
}

/**
 * True when a caller-supplied `relativeDir` fallback (index has no entry for
 * the session being deleted) names something that must never be deleted via
 * that fallback: the sessions root itself, `main`/any main-chat folder,
 * `.staging`, `index.json`, any traversal/absolute escape, or the folder of
 * ANY other indexed session. Exported for the sessionIpc pre-check.
 */
export function isProtectedSessionRelativeDir(relativeDir: string): boolean {
  let abs: string
  try {
    abs = resolveSessionDirAbs(relativeDir)
  } catch {
    return true
  }
  const norm = relativeDir.replace(/\\/g, '/')
  const parts = norm.split('/').filter((part) => part.length > 0)
  const first = parts[0] ?? ''
  if (first === STAGING_DIRNAME || first === 'index.json' || isMainChatId(first)) return true
  if (first === MAIN_CHAT_FOLDER_NAME) return true
  // Any other indexed session's folder (legacy absolute dirs included).
  try {
    for (const item of loadIndex().items) {
      let itemAbs: string
      try {
        itemAbs = resolveEntryDirAbs(item)
      } catch {
        continue
      }
      if (itemAbs === abs) return true
    }
  } catch {
    return true // index unreadable — fail closed on the fallback path
  }
  return false
}

/**
 * Delete a session (recursive) and remove its index entry, plus its
 * attach-before-send staging dir (if any) so nothing is left behind.
 * Project-bound sessions only drop the index entry + tombstone: the user's
 * project folder (and everything in it) is never touched.
 * `relativeDir` is an optional fallback for sessions the renderer shows but the
 * index no longer knows (legacy rows deleted before index-delete existed) — the
 * folder still gets removed, otherwise the delete would leave files behind.
 * Returns { removed: true } if anything was deleted, { removed: false } otherwise.
 */
export function deleteSessionDir(
  sessionId: string,
  relativeDir?: string,
  /**
   * #249 — a bot's OWN main chat is not deletable through the normal session
   * path (it is the bot's permanent context). Only the bot cascade passes
   * `allowMainChat`; `tombstone:false` keeps the id reusable, otherwise
   * recreating a bot with the same id could never get a working main chat
   * (every `ensureSessionDir` answered `recreated` with a fresh id, which the
   * renderer — which sends with `main_<botId>` — would never adopt).
   */
  opts?: { allowMainChat?: boolean; tombstone?: boolean },
): DeleteSessionResult {
  const safe = assertSafeSessionId(sessionId)
  if (isMainChatId(safe) && opts?.allowMainChat !== true) {
    return { removed: false, reason: 'main-chat' }
  }
  const tombstone = opts?.tombstone !== false
  const existing = getSessionEntry(safe)

  // Nothing to remove for the project folder (it is the user's); the session
  // folder under dataRoot/sessions is removed by the normal path below.

  // Prefer the indexed dir; otherwise accept a jail-validated caller-supplied
  // one — but NEVER a protected dir (main chat, .staging, index.json, or any
  // other indexed session's folder). Without an index entry that fallback was
  // an arbitrary-directory-deletion bypass inside sessions/.
  let target: string | undefined = existing?.relativeDir
  let protectedFallback = false
  if (!target && typeof relativeDir === 'string' && relativeDir) {
    if (isProtectedSessionRelativeDir(relativeDir)) protectedFallback = true
    else target = relativeDir
  }
  if (protectedFallback) {
    return { removed: false, reason: 'protected-dir' }
  }

  if (target) {
    let dirLeftBehind = false
    let removeError: string | undefined
    try {
      const r = removeSessionFolder(resolveSessionDirAbs(target))
      dirLeftBehind = !r.gone
      removeError = r.error
    } catch {
      // poisoned path → nothing we can remove (keep the entry drop + tombstone)
      dirLeftBehind = true
    }
    deleteSessionStaging(safe)
    if (tombstone) markDeleted(safe)
    else dropIndexEntry(safe)
    return {
      removed: true,
      relativeDir: target,
      ...(dirLeftBehind ? { dirLeftBehind: true } : {}),
      ...(removeError ? { removeError } : {}),
    }
  }

  // No entry — still tombstone so a future ensureSessionDir can't resurrect an
  // already-deleted id (delete is final, idempotent).
  if (tombstone && !isSessionDeleted(safe)) {
    const idx = loadIndex()
    idx.deleted = [...(idx.deleted ?? []), safe]
    saveIndex(idx)
  }
  deleteSessionStaging(safe)
  return { removed: false }
}

export interface ReconcileResult {
  dropped: number
  kept: number
  /** sessionIds dropped as ghosts (folders missing) — consumed by the broadcast layer. */
  droppedIds: string[]
}

/**
 * Startup reconciliation: drop ghost index entries whose session folders no
 * longer exist on disk (e.g. a crash removed the folder but not the entry).
 * Never adopts orphan folders — those are user history left untouched.
 * Idempotent and fail-safe: an unreadable/missing sessions dir never drops data.
 */
export function reconcileIndex(): ReconcileResult {
  const idx = loadIndexOrEmpty()
  if (idx.items.length === 0) return { dropped: 0, kept: 0, droppedIds: [] }

  const dir = sessionsDir()
  if (!existsSync(dir)) return { dropped: 0, kept: idx.items.length, droppedIds: [] }

  const kept: SessionIndexEntry[] = []
  const droppedIds: string[] = []
  for (const item of idx.items) {
    if (sessionFolderExists(item)) kept.push(item)
    else droppedIds.push(item.sessionId)
  }

  if (droppedIds.length === 0) return { dropped: 0, kept: kept.length, droppedIds: [] }
  idx.items = kept
  saveIndex(idx)
  return { dropped: droppedIds.length, kept: kept.length, droppedIds }
}

// ── Project folder operations ──

/** Error codes for project operations. */
export const E_PROJECT_INVALID_NAME = 'E_PROJECT_INVALID_NAME'
export const E_PROJECT_MISSING = 'E_PROJECT_MISSING'
export const E_PROJECT_CONFLICT = 'E_PROJECT_CONFLICT'
export const E_PROJECT_RUNNING = 'E_PROJECT_RUNNING'
export const E_PROJECT_RENAME_FAILED = 'E_PROJECT_RENAME_FAILED'
export const E_PROJECT_NOT_FOUND = 'E_PROJECT_NOT_FOUND'

/** Windows reserved basenames (case-insensitive) including CON.txt. */
const WINDOWS_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

/** Validate a caller-supplied project folder. Must be absolute, no traversal, real directory. */
function validateProjectPath(input: string): string {
  if (typeof input !== 'string' || input.trim().length === 0) throw new Error(E_PROJECT_INVALID_NAME)
  if (!isAbsolute(input)) throw new Error(E_PROJECT_INVALID_NAME)
  const parts = input.replace(/\\/g, '/').split('/').filter((p) => p.length > 0)
  if (parts.some((p) => p === '..')) throw new Error(E_PROJECT_INVALID_NAME)
  const abs = resolve(input)
  if (!existsSync(abs)) throw new Error(E_PROJECT_MISSING)
  if (!statSync(abs).isDirectory()) throw new Error(E_PROJECT_MISSING)
  return abs
}

/** Validate a project rename name. Returns normalized basename or throws fatiao errors. */
function validateProjectRenameName(name: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) throw new Error(E_PROJECT_INVALID_NAME)
  // Reject leading/trailing whitespace, trailing dot, trailing space BEFORE any trim
  if (name !== name.trim() || name.endsWith('.') || name.endsWith(' ')) throw new Error(E_PROJECT_INVALID_NAME)
  if (name === '.' || name === '..') throw new Error(E_PROJECT_INVALID_NAME)
  if (name.includes('/') || name.includes('\\')) throw new Error(E_PROJECT_INVALID_NAME)
  if (name.includes('\0')) throw new Error(E_PROJECT_INVALID_NAME)
  if (/[<>:"/\\|?*]/.test(name)) throw new Error(E_PROJECT_INVALID_NAME)
  const parts = name.split(/[\/\\]+/).filter((p) => p.length > 0)
  if (parts.length !== 1) throw new Error(E_PROJECT_INVALID_NAME)
  const base = parts[0]
  if (base.length > 255) throw new Error(E_PROJECT_INVALID_NAME)
  if (WINDOWS_RESERVED.has(base.toUpperCase())) throw new Error(E_PROJECT_INVALID_NAME)
  // Reject any basename whose stem equals a reserved name, case-insensitive
  const upperBase = base.toUpperCase()
  const dotIndex = upperBase.indexOf('.')
  const stem = dotIndex > -1 ? upperBase.slice(0, dotIndex) : upperBase
  if (WINDOWS_RESERVED.has(stem)) throw new Error(E_PROJECT_INVALID_NAME)
  return base
}

/**
 * Comparison key for project paths: strip trailing slashes, resolve, lowercase on win32.
 * Used ONLY for matching session entries; never stored or used for filesystem ops.
 */
function projectPathKey(p: string): string {
  let abs = resolve(p)
  if (process.platform === 'win32') {
    abs = abs.replace(/\/+$/, '')
    abs = abs.toLowerCase()
  } else {
    abs = abs.replace(/\/+$/, '')
  }
  return abs
}

/**
 * Exported comparison key for project paths. Case-folded on win32 (a lowercased
 * or slash-variant path is the SAME project there), trailing-slash-insensitive
 * everywhere. Callers that gate on "is this project running" must use this,
 * never `resolve(a) === resolve(b)`.
 */
export { projectPathKey }

/**
 * Rename a project folder's final path component and update all bound sessions.
 *
 * Supports case-only rename on case-insensitive filesystems (macOS/Windows):
 * when sourceAbs.toLowerCase() === targetAbs.toLowerCase() and sourceAbs !== targetAbs,
 * skip E_PROJECT_CONFLICT and perform a two-step rename via temp sibling
 * (sourceAbs -> tmp -> targetAbs) with rollback on error.
 *
 * Normalizes paths consistently across renameProject and removeProject:
 * strip trailing slashes/backslashes (preserving / and C:\), resolve,
 * fold case on win32.
 *
 * Validates: absolute existing directory, invalid names (empty, ., .., separators,
 * NUL, Windows-invalid chars, trailing dot/space, reserved names, overlong).
 * Same-name no-op: returns current path + affected ids without mutation.
 *
 * Atomic: renames real directory, then updates every matching SessionIndexEntry.projectPath.
 * If index write fails, attempts rollback of directory rename.
 *
 * Errors: E_PROJECT_INVALID_NAME, E_PROJECT_MISSING, E_PROJECT_CONFLICT,
 *         E_PROJECT_RUNNING, E_PROJECT_RENAME_FAILED, E_PROJECT_NOT_FOUND.
 */
export function renameProject(projectPath: string, newName: string): { path: string; sessionIds: string[] } {
  const root = ensureDataRoot()

  // Validate source exists — keep exact casing!
  const sourceAbs = validateProjectPath(projectPath)

  // Validate target name
  const validName = validateProjectRenameName(newName)

  // Comparison key for matching (case-insensitive on win32)
  const sourceKey = projectPathKey(sourceAbs)

  // Parent dir and target path — keep raw casing for filesystem operations
  const parentDir = resolve(sourceAbs, '..')
  const targetAbs = join(parentDir, validName)

  // Case-only rename on case-insensitive FS: two-step via temp
  const isCaseOnly = sourceAbs.toLowerCase() === targetAbs.toLowerCase() && sourceAbs !== targetAbs

  // Check target conflict — throw immediately if target exists (before session validation)
  if (!isCaseOnly) {
    const currentBasename = basename(sourceAbs)
    if (validName === currentBasename) {
      // Same-name no-op: return unchanged path and affected ids without filesystem mutation
      const idx = loadIndex()
      const affected = idx.items.filter((it) => it.projectPath && projectPathKey(it.projectPath) === sourceKey)
      const sessionIds: string[] = affected.map((it) => it.sessionId)
      return { path: sourceAbs, sessionIds }
    }

    if (existsSync(targetAbs)) {
      throw new Error(E_PROJECT_CONFLICT)
    }
  } else if (existsSync(targetAbs)) {
    // Case-only rename is only safe on a case-INSENSITIVE filesystem, where
    // `targetAbs` is the same directory as `sourceAbs`. On a case-sensitive one
    // (Linux) it is a DIFFERENT directory and the rename would silently replace
    // it — refuse instead. Same dev+ino means the OS already folds case.
    let sameDir = false
    try {
      const from = lstatSync(sourceAbs)
      const to = lstatSync(targetAbs)
      sameDir = from.dev === to.dev && from.ino === to.ino
    } catch {
      sameDir = false
    }
    if (!sameDir) throw new Error(E_PROJECT_CONFLICT)
  }

  // Validate bound sessions exist BEFORE any filesystem rename
  const idx = loadIndex()
  const affected = idx.items.filter((it) => it.projectPath && projectPathKey(it.projectPath) === sourceKey)
  if (affected.length === 0) throw new Error(E_PROJECT_NOT_FOUND)

  const sessionIds: string[] = affected.map((it) => it.sessionId)

  // Perform filesystem rename AFTER validating bound sessions exist
  if (isCaseOnly) {
    const tempName = `${validName}.tmp.${process.pid}.${Date.now()}`
    const tempAbs = join(parentDir, tempName)
    try {
      renameSync(sourceAbs, tempAbs)
      renameSync(tempAbs, targetAbs)
    } catch {
      try { renameSync(tempAbs, sourceAbs) } catch {}
      throw new Error(E_PROJECT_RENAME_FAILED)
    }
  } else {
    try {
      renameSync(sourceAbs, targetAbs)
    } catch {
      throw new Error(E_PROJECT_RENAME_FAILED)
    }
  }

  // Update index entries with new targetAbs
  const updated: SessionIndexEntry[] = []
  for (const it of idx.items) {
    if (it.projectPath && projectPathKey(it.projectPath) === sourceKey) {
      it.projectPath = targetAbs
    }
    updated.push(it)
  }

  saveIndexSafely()

  return { path: targetAbs, sessionIds }

  /** Index write is the last fallible step: roll the directory rename back first. */
  function saveIndexSafely(): void {
    try {
      saveIndex({ ...idx, items: updated })
    } catch (err) {
      try {
        if (isCaseOnly) {
          const backName = `${basename(sourceAbs)}.tmp.rollback.${process.pid}.${Date.now()}`
          const backAbs = join(parentDir, backName)
          renameSync(targetAbs, backAbs)
          renameSync(backAbs, sourceAbs)
        } else {
          renameSync(targetAbs, sourceAbs)
        }
      } catch {
        // best-effort: the original index error is the one worth reporting
      }
      throw err
    }
  }
}

/**
 * Remove project grouping from all bound sessions.
 *
 * Keeps: local project directory, all files, session directories, transcripts,
 * uploads, artifacts, titles and other index fields.
 *
 * Removes: projectPath field from matching entries.
 *
 * Allows removing a project whose folder was already deleted on disk!
 * Validates absolute path and rejects `..` traversal, normalizes path,
 * does NOT throw E_PROJECT_MISSING when existsSync(abs) is false —
 * still clear/detach sessions matching that normalized project path.
 *
 * Returns: affected session IDs.
 */
export function removeProject(projectPath: string): { removed: true; sessionIds: string[] } {
  if (typeof projectPath !== 'string' || projectPath.trim().length === 0) {
    throw new Error(E_PROJECT_INVALID_NAME)
  }
  if (!isAbsolute(projectPath)) throw new Error(E_PROJECT_INVALID_NAME)
  const parts = projectPath.replace(/\\/g, '/').split('/').filter((p) => p.length > 0)
  if (parts.some((p) => p === '..')) throw new Error(E_PROJECT_INVALID_NAME)
  const sourceAbs = resolve(projectPath)

  // Find all sessions bound to this project using comparison key
  const idx = loadIndex()
  const sourceKey = projectPathKey(sourceAbs)
  const affected = idx.items.filter((it) => it.projectPath && projectPathKey(it.projectPath) === sourceKey)

  if (affected.length === 0) throw new Error(E_PROJECT_NOT_FOUND)

  const sessionIds: string[] = affected.map((it) => it.sessionId)
  const updated: SessionIndexEntry[] = []

  for (const it of idx.items) {
    if (it.projectPath && projectPathKey(it.projectPath) === sourceKey) {
      const { projectPath: _, ...rest } = it
      updated.push(rest)
    } else {
      updated.push(it)
    }
  }

  saveIndex({ ...idx, items: updated })

  return { removed: true, sessionIds }
}
