/**
 * library/migrate.ts — issue #192 one-time disk migration.
 *
 * Moves everything under ONE global root on disk (`dataRoot/library/`):
 *   1. `dataRoot/artifacts/`            → `dataRoot/library/`
 *      (index.json, <id>.json docs, derived blobs, <id>.media/ — flat, unchanged naming)
 *   2. every ordinary session's agent cwd
 *      `dataRoot/sessions/<relativeDir>` → `dataRoot/library/files/<sessionId>/`
 *      (the session folder under sessions/ keeps ONLY transcripts/ subagents/
 *      subagents-state.json .artifact-root ui-events.jsonl + the legacy names)
 *   3. open-slide projects found in the moved session cwds
 *      `library/files/<sid>/slides/…`-rooted projects → `library/slides/<projectId>/`
 *      (a project root = a dir holding open-slide.config.ts AND slides/)
 *
 * Contract (spec §2):
 *  - idempotent, resumable, never blocking the UI (async, fire-and-forget),
 *    never fatal (a failure leaves the old layout readable).
 *  - every move is `renameSync` inside the same data root (a session tree with
 *    node_modules moves in O(1) per directory — never a copy).
 *  - progress is recorded in `library/.migration.json` so a crash between the
 *    rename and the marker write resumes instead of re-moving.
 *  - a poisoned session entry (bad relativeDir) is SKIPPED and recorded —
 *    never aborts the whole migration.
 *  - `projectPath` sessions are untouched: their cwd is the user's folder.
 *  - silent: one diag line on completion, no progress UI, no notification.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'fs'
import {
  basename,
  join,
  relative,
  sep,
} from 'path'
import {
  libraryFilesRoot,
  sessionEntryDirAbs,
  listIndexEntries,
  getSessionEntry,
  type SessionIndexEntry,
} from '../session/store'
import { appendDiag } from '../agent/agentDiag'
import { PROJECT_CONFIG_FILE, PROJECT_SLIDES_DIR } from '../workspace/protocol'
import { UI_EVENTS_FILENAME } from '../session/uiEvents'

const MIGRATION_MARKER = '.migration.json'
const MIGRATION_VERSION = 1

interface MigrationMarker {
  version: number
  artifactsDir: 'done' | 'pending'
  sessionsMoved: string[]
  slidesMoved: string[]
  /** entries deliberately not migrated (poisoned relativeDir), with the reason */
  skipped?: { sessionId: string; reason: string }[]
}

function emptyMarker(): MigrationMarker {
  return { version: MIGRATION_VERSION, artifactsDir: 'pending', sessionsMoved: [], slidesMoved: [] }
}

function markerPath(libraryRoot: string): string {
  return join(libraryRoot, MIGRATION_MARKER)
}

function readMarker(libraryRoot: string): MigrationMarker {
  try {
    const fp = markerPath(libraryRoot)
    if (!existsSync(fp)) return emptyMarker()
    const raw = JSON.parse(readFileSync(fp, 'utf-8'))
    return {
      version: typeof raw.version === 'number' ? raw.version : MIGRATION_VERSION,
      artifactsDir: raw.artifactsDir === 'done' ? 'done' : 'pending',
      sessionsMoved: Array.isArray(raw.sessionsMoved) ? raw.sessionsMoved.filter((s: unknown) => typeof s === 'string') : [],
      slidesMoved: Array.isArray(raw.slidesMoved) ? raw.slidesMoved.filter((s: unknown) => typeof s === 'string') : [],
      ...(Array.isArray(raw.skipped) ? { skipped: raw.skipped } : {}),
    }
  } catch {
    // A corrupt marker reads as "nothing done yet" — every step below is
    // idempotent, so the worst case is re-checking already-moved entries.
    return emptyMarker()
  }
}

function writeMarker(libraryRoot: string, marker: MigrationMarker): void {
  mkdirSync(libraryRoot, { recursive: true })
  writeFileSync(markerPath(libraryRoot), JSON.stringify(marker, null, 2), 'utf-8')
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Move every entry of `from` that `to` lacks, then rmdir `from` when empty. */
function mergeDirInto(from: string, to: string): void {
  if (!isDir(from)) return
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const src = join(from, name)
    const dst = join(to, name)
    if (existsSync(dst)) continue // keep the target (crash-merge rule)
    try {
      renameSync(src, dst)
    } catch {
      // held file → left in `from`; the rmdir below then fails too (harmless)
    }
  }
  try {
    rmdirSync(from) // only succeeds when empty
  } catch {
    // not empty (held files) — leave it; the next boot pass retries
  }
}

// ── step 1: artifacts/ → library/ ──────────────────────────────────

function migrateArtifactsDir(dataRoot: string, libraryRoot: string): void {
  const from = join(dataRoot, 'artifacts')
  const to = libraryRoot
  if (!existsSync(from) && existsSync(to)) return // already migrated
  if (!existsSync(from)) {
    // Fresh root: nothing to move; create the library dir so the marker has a home.
    mkdirSync(to, { recursive: true })
    return
  }
  if (!existsSync(to)) {
    // The fast path: one atomic rename of the whole tree.
    try {
      mkdirSync(libraryRoot, { recursive: true })
      renameSync(from, to)
      return
    } catch {
      // Cross-device or held → fall through to the merge path (a copy would
      // violate the O(1) rule only across devices, which cannot happen inside
      // one data root; the merge is the safe catch-all).
    }
  }
  // Both exist (crash between the rename and the marker write, or a user with
  // a fresh library): merge entry-by-entry, never overwriting.
  mergeDirInto(from, to)
}

// ── step 2: one ordinary session, crash-safe ───────────────────────

/** Names that STAY in the session's storage folder under sessions/ (spec §1). */
const SESSION_KEEP_NAMES = new Set([
  'transcripts',
  'subagents',
  'subagents-state.json',
  '.artifact-root',
  // legacy layout names (read fallback still lives in sessionLayout.ts)
  'pi-sessions',
  'pi-subagents',
  'pi-subagents-state.json',
  // the durable ui-events log (uiEvents.ts UI_EVENTS_FILENAME — grepped, not guessed)
  UI_EVENTS_FILENAME,
])

function mkdirParents(p: string): void {
  mkdirSync(p, { recursive: true })
}

/**
 * Finish one session move: pull the keep-set out of `tmp` into the session's
 * storage dir, then rename `tmp` → `final`. Safe to run twice (every step is
 * exists-guarded).
 */
function finishSessionMove(
  dataRoot: string,
  tmp: string,
  final: string,
  storageDir: string,
): void {
  for (const name of SESSION_KEEP_NAMES) {
    const src = join(tmp, name)
    if (!existsSync(src)) continue
    const dst = join(storageDir, name)
    mkdirParents(storageDir)
    if (existsSync(dst)) continue // keep the target, log
    try {
      renameSync(src, dst)
    } catch {
      // held → stays in tmp; the final rename below then fails and the whole
      // session is retried on the next boot (still crash-safe).
      continue
    }
  }
  try {
    renameSync(tmp, final)
  } catch {
    // A tree still held by an external process: `final` may not exist yet, so
    // the next boot resumes from `tmp` (exists(tmp) → finish again).
  }
  void dataRoot
}

/**
 * Merge what a (partially moved) storage dir still holds into the final cwd.
 * Only cwd entries move: the keep-set (transcripts/ui-events/…) stays in the
 * storage dir, and an existing target is never overwritten.
 */
function mergeSessionLeftovers(storageDir: string, final: string): void {
  if (!isDir(storageDir)) return
  mkdirSync(final, { recursive: true })
  for (const name of readdirSync(storageDir)) {
    if (SESSION_KEEP_NAMES.has(name)) continue
    const src = join(storageDir, name)
    const dst = join(final, name)
    if (existsSync(dst)) continue
    try {
      renameSync(src, dst)
    } catch {
      // held → retried next boot
    }
  }
}

function migrateOneSession(
  dataRoot: string,
  libraryRoot: string,
  entry: SessionIndexEntry,
  marker: MigrationMarker,
): void {
  if (entry.projectPath) return // the user's own folder — never moved
  if (!entry.relativeDir) return
  if (marker.sessionsMoved.includes(entry.sessionId)) return
  const final = join(libraryFilesRoot(dataRoot), entry.sessionId)
  const tmp = join(libraryFilesRoot(dataRoot), `.${entry.sessionId}.tmp`)
  let storageDir: string
  try {
    storageDir = sessionEntryDirAbs(entry)
  } catch {
    // Poisoned relativeDir: skip, record, never abort the migration.
    marker.skipped = marker.skipped ?? []
    marker.skipped.push({ sessionId: entry.sessionId, reason: 'poisoned-relativeDir' })
    return
  }
  try {
    if (!existsSync(storageDir)) {
      // Ghost entry (folder gone): nothing to move.
      marker.sessionsMoved.push(entry.sessionId)
      return
    }
    mkdirSync(libraryFilesRoot(dataRoot), { recursive: true })
    if (existsSync(tmp)) {
      // A previous pass already renamed the folder out — finish it.
      finishSessionMove(dataRoot, tmp, final, storageDir)
    } else if (existsSync(final)) {
      // Partially-moved or moved-then-touched (e.g. tooling created the cwd
      // before this pass ran): merge what the storage dir still holds.
      mergeSessionLeftovers(storageDir, final)
    } else {
      try {
        renameSync(storageDir, tmp)
        // Recreate the storage dir immediately: the worker keeps writing
        // transcripts there and the index entry still points at it.
        mkdirSync(storageDir, { recursive: true })
      } catch {
        // Held folder (Defender / open handle) — skip, retried next boot.
        marker.skipped = marker.skipped ?? []
        marker.skipped.push({ sessionId: entry.sessionId, reason: 'rename-failed' })
        return
      }
      finishSessionMove(dataRoot, tmp, final, storageDir)
    }
    marker.sessionsMoved.push(entry.sessionId)
  } catch {
    // Anything unexpected: record and keep going. The old layout stays readable
    // (the storage dir was recreated / never removed).
    try {
      if (!existsSync(storageDir)) mkdirSync(storageDir, { recursive: true })
    } catch { /* nothing more we can do */ }
    marker.skipped = marker.skipped ?? []
    marker.skipped.push({ sessionId: entry.sessionId, reason: 'unexpected-error' })
  }
  void libraryRoot
}

// ── step 3: slides projects → library/slides/<projectId> ───────────

function isSlidesProjectRoot(dir: string): boolean {
  return existsSync(join(dir, PROJECT_CONFIG_FILE)) && isDir(join(dir, PROJECT_SLIDES_DIR))
}

/**
 * Find a slides-project root at or below `start` (a project is a DIRECTORY
 * INSIDE the session cwd — e.g. `<cwd>/my-deck/` — not an ancestor), without
 * leaving `bound` (`library/files`). Depth-capped so a huge cwd cannot stall boot.
 */
function findSlidesProjectRoot(start: string, bound: string): string | null {
  const boundNorm = (bound.endsWith(sep) ? bound : bound + sep).toLowerCase()
  const inBound = (p: string): boolean => {
    const n = (p.endsWith(sep) ? p : p + sep).toLowerCase()
    return n === boundNorm || n.startsWith(boundNorm)
  }
  const queue: string[] = [start]
  let budget = 2000 // dirs probed per session; a real cwd never comes close
  while (queue.length > 0 && budget-- > 0) {
    const cur = queue.shift()!
    // `start` is the session cwd itself. In the legacy layout `ensureSlidesProject`
    // created the project AT the cwd root, so the cwd is a project root too — but it
    // also holds the session's own storage (uploads, agent deliverables, transcripts
    // before step 2 pulled them out). Splitting those apart needs a file-classification
    // guess that would silently lose work, so a cwd-root project STAYS at
    // `library/files/<sid>` and is registered as a project by its absolute root
    // (the workspace registry keys by root, not by session). Only child projects move.
    if (cur !== start && isSlidesProjectRoot(cur)) return cur
    let children: string[] = []
    try {
      children = readdirSync(cur, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => join(cur, e.name))
    } catch {
      children = []
    }
    for (const child of children) {
      if (inBound(child)) queue.push(child)
    }
  }
  return null
}

/** Recursively rewrite `…/files/<sid>/slides/<oldProj>/…` paths to the new root. */
function rewriteSlidesPath(value: unknown, fromPrefix: string, toPrefix: string): unknown {
  if (typeof value === 'string') {
    if (value.replace(/\\/g, '/').startsWith(fromPrefix)) {
      return toPrefix + value.replace(/\\/g, '/').slice(fromPrefix.length)
    }
    return value
  }
  if (Array.isArray(value)) return value.map((v) => rewriteSlidesPath(v, fromPrefix, toPrefix))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteSlidesPath(v, fromPrefix, toPrefix)
    }
    return out
  }
  return value
}

/**
 * Every slides-project root inside one session cwd (child dirs only — the cwd
 * itself is the session's own tree, see findSlidesProjectRoot).
 */
function collectSlidesProjectRoots(cwd: string, bound: string): string[] {
  const out: string[] = []
  const queue: string[] = [cwd]
  let budget = 2000
  for (let i = 0; i < queue.length && budget-- > 0; i++) {
    const cur = queue[i]
    if (cur !== cwd && isSlidesProjectRoot(cur)) {
      out.push(cur)
      continue // nested projects inside a project are its own concern
    }
    try {
      for (const e of readdirSync(cur, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue
        const child = join(cur, e.name)
        if (child.startsWith(bound + sep) || child === bound) queue.push(child)
      }
    } catch {
      // unreadable dir → skip
    }
  }
  return out
}

function migrateSlidesProjects(dataRoot: string, libraryRoot: string, marker: MigrationMarker): void {
  const filesRoot = libraryFilesRoot(dataRoot)
  const slidesRoot = join(libraryRoot, 'slides')
  if (!isDir(filesRoot)) return
  for (const sid of readdirSync(filesRoot)) {
    if (sid.startsWith('.')) continue // tmp dirs
    const cwd = join(filesRoot, sid)
    if (!isDir(cwd)) continue
    for (const found of collectSlidesProjectRoots(cwd, filesRoot)) {
      if (marker.slidesMoved.includes(basename(found))) continue // already moved
      const dirName = basename(found)
      let projectId = dirName
      let n = 1
      while (existsSync(join(slidesRoot, projectId))) {
        projectId = `${dirName}-${n}`
        n++
      }
      const target = join(slidesRoot, projectId)
      // The doc-rewrite prefix must be derived from the REAL root, not a hardcoded
      // `files/<sid>/slides/<name>`: a project can sit anywhere inside the cwd
      // (`<cwd>/my-deck`, `<cwd>/decks/demo`), and a doc written before step 2 still
      // names the pre-migration `sessions/<rel>/…` path. Rewrite against every form.
      const relFromCwd = relative(cwd, found).replace(/\\/g, '/')
      const fromPrefixes = [`library/files/${sid}/${relFromCwd}`]
      try {
        const entry = getSessionEntry(sid)
        const relDir = String(entry?.relativeDir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        if (relDir) fromPrefixes.push(`sessions/${relDir}/${relFromCwd}`)
      } catch {
        // no entry → only the post-step-2 form
      }
      const toPrefix = `library/slides/${projectId}`.replace(/\\/g, '/')
      try {
        mkdirSync(slidesRoot, { recursive: true })
        renameSync(found, target)
        marker.slidesMoved.push(projectId)
      } catch {
        // held project tree → skip; retried next boot (idempotent by projectId)
        continue
      }
      // Rewrite artifact docs whose content.path / sourcePath pointed at the old
      // in-cwd project root (dataRoot-relative form).
      const docsDir = libraryRoot
      for (const name of existsSync(docsDir) ? readdirSync(docsDir) : []) {
        if (!name.endsWith('.json') || name === 'index.json' || name.startsWith('.')) continue
        const fp = join(docsDir, name)
        let raw: string
        try {
          raw = readFileSync(fp, 'utf-8')
        } catch {
          continue
        }
        if (!fromPrefixes.some((p) => raw.includes(p))) continue
        try {
          let json: unknown = JSON.parse(raw)
          for (const fromPrefix of fromPrefixes) json = rewriteSlidesPath(json, fromPrefix, toPrefix)
          writeFileSync(fp, JSON.stringify(json, null, 2), 'utf-8')
        } catch {
          // corrupt doc → leave it (the store quarantines it on read, as today)
        }
      }
    }
  }
}

// ── entry point ────────────────────────────────────────────────────

let started = false

/**
 * Run the one-time library migration. Fire-and-forget safe: callers `void` it
 * and `.catch` → diag. Never throws out of the returned promise; never fatal
 * (a failure leaves the old layout readable). Safe to call twice per boot
 * (the second call is a no-op via the `started` latch + the marker file).
 */
export async function runLibraryMigration(dataRoot: string): Promise<void> {
  if (started) return
  started = true
  await Promise.resolve().then(() => runMigrationSync(dataRoot))
}

/** Synchronous core, separated so the selfcheck can drive it directly. */
export function runMigrationSync(dataRoot: string): MigrationMarker {
  const libraryRoot = join(dataRoot, 'library')
  const marker = readMarker(libraryRoot)

  // Step 1: the artifact surface.
  if (marker.artifactsDir !== 'done') {
    migrateArtifactsDir(dataRoot, libraryRoot)
    marker.artifactsDir = 'done'
    writeMarker(libraryRoot, marker)
  }

  // Step 2: the session cwds (index entries only — ghosts/no-entry are skipped).
  let entries: SessionIndexEntry[] = []
  try {
    entries = listIndexEntries()
  } catch {
    entries = []
  }
  for (const entry of entries) {
    migrateOneSession(dataRoot, libraryRoot, entry, marker)
  }
  // Entries hidden from listIndexEntries (drafts / no title) still have a cwd:
  // include every indexed entry that is not already handled.
  for (const entry of listAllIndexEntriesSafe(dataRoot)) {
    if (!entries.includes(entry)) migrateOneSession(dataRoot, libraryRoot, entry, marker)
  }
  writeMarker(libraryRoot, marker)

  // Step 3: slides projects (only after step 2 — the source is library/files/…).
  migrateSlidesProjects(dataRoot, libraryRoot, marker)

  writeMarker(libraryRoot, marker)
  appendDiag(dataRoot, {
    phase: 'library.migrate.done',
    sessionsMoved: marker.sessionsMoved.length,
    slidesMoved: marker.slidesMoved.length,
    skipped: marker.skipped?.length ?? 0,
  })
  return marker
}

/** Full index read (drafts included) that never throws. */
function listAllIndexEntriesSafe(dataRoot: string): SessionIndexEntry[] {
  try {
    const out: SessionIndexEntry[] = []
    const seen = new Set<string>()
    for (const e of listIndexEntries()) {
      if (!seen.has(e.sessionId)) {
        seen.add(e.sessionId)
        out.push(e)
      }
    }
    // listIndexEntries hides drafts / never-sent rows; those still have folders
    // (and a cwd) that must move too. Read the raw index file once, resolve
    // each extra id through the store's own entry lookup (jail + shape).
    try {
      const raw = JSON.parse(readFileSync(join(dataRoot, 'sessions', 'index.json'), 'utf-8'))
      for (const item of Array.isArray(raw?.items) ? raw.items : []) {
        const id = typeof item?.sessionId === 'string' ? item.sessionId : ''
        if (!id || seen.has(id)) continue
        if (typeof item?.relativeDir !== 'string' || !item.relativeDir) continue
        const entry = getSessionEntry(id)
        if (entry && !seen.has(entry.sessionId)) {
          seen.add(entry.sessionId)
          out.push(entry)
        }
      }
    } catch {
      // no/unreadable index → only the visible entries
    }
    return out
  } catch {
    return []
  }
}

