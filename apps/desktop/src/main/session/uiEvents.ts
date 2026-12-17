import { appendFileSync, existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveSessionAbsolutePath, getSessionEntry } from './store'

export const UI_EVENTS_VERSION = 1 as const
export const UI_EVENTS_FILENAME = 'ui-events.jsonl'
export const UI_EVENTS_MAX_PATCH_BYTES = 64 * 1024

/** In-memory seq cache `resolved path -> last seq`. Lazy-init reads only the trailing chunk. */
const lastSeqByFile = new Map<string, number>()
const lastSeqSizeByFile = new Map<string, number>()
const lastSeqMtimeByFile = new Map<string, number>()
const lastSeqInoByFile = new Map<string, number>()
const SEQ_TAIL_BYTES = 64 * 1024
const LAST_SEQ_CACHE_MAX = 2048

function clearSeqEntry(path: string): void {
  lastSeqByFile.delete(path)
  lastSeqSizeByFile.delete(path)
  lastSeqMtimeByFile.delete(path)
  lastSeqInoByFile.delete(path)
}

export function __testClearLastSeqCache(): void {
  lastSeqByFile.clear()
  lastSeqSizeByFile.clear()
  lastSeqMtimeByFile.clear()
  lastSeqInoByFile.clear()
}
export function __testLastSeqCacheSize(): number { return lastSeqByFile.size }

function parseSeqFromLine(line: string): number | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return typeof parsed?.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : null
  } catch {
    return null
  }
}

function scanLinesBackwards(lines: string[], minIndex: number): number | null {
  for (let i = lines.length - 1; i >= minIndex; i--) {
    const seq = parseSeqFromLine(lines[i])
    if (seq !== null) return seq
  }
  return null
}

function readTailSeq(path: string, size: number): number {
  const tailStart = Math.max(0, size - SEQ_TAIL_BYTES)
  if (tailStart === 0) {
    const raw = readFileSync(path, 'utf8')
    return scanLinesBackwards(raw.split('\n'), 0) ?? 0
  }
  const chunkLen = size - tailStart
  const buf = Buffer.alloc(chunkLen)
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    let offset = tailStart
    let filled = 0
    while (filled < chunkLen) {
      const n = readSync(fd, buf, filled, chunkLen - filled, offset)
      if (n <= 0) break
      filled += n
      offset += n
    }
    const text = buf.subarray(0, filled).toString('utf8')
    // Discard the leading partial line up to the first newline so UTF-8 boundary splits
    // and truncated JSON fragments at `tailStart` are never parsed.
    const firstNewline = text.indexOf('\n')
    if (firstNewline !== -1 && firstNewline < text.length - 1) {
      const tailLines = text.slice(firstNewline + 1).split('\n')
      const tailSeq = scanLinesBackwards(tailLines, 0)
      if (tailSeq !== null) return tailSeq
    }
    // Fallback to full-file scan when the last line exceeds 64KB (or trailing chunk has
    // no valid JSON lines).
    const raw = readFileSync(path, 'utf8')
    return scanLinesBackwards(raw.split('\n'), 0) ?? 0
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* best-effort */ }
    }
  }
}

/**
 * Resolve the next append seq for `path` without scanning the whole file.
 * Steady-state appends reuse the cached high-water seq (`lastSeqByFile`); any external
 * change (growth, shrink/truncation, rewrite, deletion) invalidates the entry and
 * re-reads from the trailing chunk. `stat.size === 0` always resets to 1.
 */
function nextAppendSeq(path: string): number {
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(path)
  } catch {
    clearSeqEntry(path)
    return 1
  }
  if (st.size === 0) {
    clearSeqEntry(path)
    return 1
  }
  const cachedSize = lastSeqSizeByFile.get(path)
  const cachedSeq = lastSeqByFile.get(path)
  const cachedMtime = lastSeqMtimeByFile.get(path)
  const cachedIno = lastSeqInoByFile.get(path)
  if (
    cachedSeq !== undefined &&
    cachedSize === st.size &&
    cachedMtime === st.mtimeMs &&
    cachedIno === st.ino
  ) {
    return cachedSeq + 1
  }
  let seq = 0
  try {
    seq = readTailSeq(path, st.size)
  } catch {
    seq = 0
  }
  return seq + 1
}

function rememberAppendSeq(path: string, seq: number): void {
  try {
    const st = statSync(path)
    if (!lastSeqByFile.has(path) && lastSeqByFile.size >= LAST_SEQ_CACHE_MAX) {
      const oldest = lastSeqByFile.keys().next().value
      if (oldest !== undefined) clearSeqEntry(oldest)
    }
    lastSeqByFile.set(path, seq)
    lastSeqSizeByFile.set(path, st.size)
    lastSeqMtimeByFile.set(path, st.mtimeMs)
    lastSeqInoByFile.set(path, st.ino)
  } catch {
    clearSeqEntry(path)
  }
}

export type UiEventKind = 'msg' | 'ask' | 'title' | 'meta'
const ALLOWED_KINDS = new Set<string>(['msg', 'ask', 'title', 'meta'])

export interface UiEvent {
  v: number
  seq: number
  ts: number
  k: UiEventKind
  id: string
  d: Record<string, unknown>
}

export interface UiEventsDiagnostics {
  badLines: number
  unknownV: number
  unknownK: number
  missingId: number
  totalLines: number
}

export interface ReadUiEventsResult {
  events: UiEvent[]
  diagnostics: UiEventsDiagnostics
}

function uiEventsPath(absSessionDir: string): string {
  return join(absSessionDir, UI_EVENTS_FILENAME)
}

/** Internal: resolve jailing — returns abs dir or null (poisoned/missing). */
function resolveJailedDir(sessionId: string): string | null {
  // getSessionEntry validates id shape via assertSafeSessionId internally;
  // resolveSessionAbsolutePath adds relativeDir jail (poisoned → null).
  const abs = resolveSessionAbsolutePath(sessionId)
  if (abs) return abs
  // If no index entry but caller expects dir, treat as jail failure.
  // Existing sessions without index fall back to workspace for cwd, but
  // ui-events are strictly per indexed session — no entry = deny.
  return null
}

export function appendUiEvent(
  sessionId: string,
  kind: UiEventKind,
  id: string,
  patch: Record<string, unknown>,
): { ok: boolean; seq?: number; message?: string } {
  let fp: string | null = null
  try {
    if (!ALLOWED_KINDS.has(kind)) {
      console.warn('[uiEvents] unknown kind:', kind)
      return { ok: false, message: `unknown kind: ${kind}` }
    }
    if (typeof id !== 'string' || !id) {
      return { ok: false, message: 'id required' }
    }
    // patch size gate — 64KB json
    const patchJson = JSON.stringify(patch ?? {})
    if (Buffer.byteLength(patchJson, 'utf8') > UI_EVENTS_MAX_PATCH_BYTES) {
      return { ok: false, message: 'patch too large (64KB limit)' }
    }
    const abs = resolveJailedDir(sessionId)
    if (!abs) {
      console.warn('[uiEvents] jail: no session entry or poisoned relativeDir', sessionId)
      return { ok: false, message: 'session not found or path escapes jail' }
    }
    // Defensive: ensure the resolved entry still matches requested id (deleted/tombstoned
    // ids resolve to null, already handled; but keep check for clarity).
    const entry = getSessionEntry(sessionId)
    if (!entry) {
      return { ok: false, message: 'session not found' }
    }
    if (!existsSync(abs)) mkdirSync(abs, { recursive: true })

    // Compute next seq from the in-memory cache; only the first touch (or a
    // truncation) reads the trailing chunk. This replaces the old full-file
    // scan on every append (O(N^2) over a session's lifetime).
    fp = uiEventsPath(abs)
    const nextSeq = nextAppendSeq(fp)

    const event: UiEvent = {
      v: UI_EVENTS_VERSION,
      seq: nextSeq,
      ts: Date.now(),
      k: kind,
      id,
      d: patch ?? {},
    }
    const line = JSON.stringify(event) + '\n'
    appendFileSync(fp, line, 'utf8')
    rememberAppendSeq(fp, nextSeq)
    return { ok: true, seq: nextSeq }
  } catch (err) {
    if (fp) clearSeqEntry(fp)
    console.warn('[uiEvents] append failed:', err)
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

export function readUiEvents(sessionId: string): ReadUiEventsResult {
  const diagnostics: UiEventsDiagnostics = {
    badLines: 0,
    unknownV: 0,
    unknownK: 0,
    missingId: 0,
    totalLines: 0,
  }
  const events: UiEvent[] = []
  try {
    const abs = resolveJailedDir(sessionId)
    if (!abs) {
      // No entry/poisoned → empty result, not an exception. Caller sees empty.
      return { events, diagnostics }
    }
    const fp = uiEventsPath(abs)
    if (!existsSync(fp)) return { events, diagnostics }
    const raw = readFileSync(fp, 'utf8')
    const lines = raw.split('\n')
    for (const line of lines) {
      if (!line.trim()) continue
      diagnostics.totalLines++
      let obj: unknown
      try {
        obj = JSON.parse(line)
      } catch {
        diagnostics.badLines++
        continue
      }
      if (obj == null || typeof obj !== 'object') {
        diagnostics.badLines++
        continue
      }
      const o = obj as Record<string, unknown>
      // v check
      if (o.v !== UI_EVENTS_VERSION) {
        diagnostics.unknownV++
        continue
      }
      // k check
      if (typeof o.k !== 'string' || !ALLOWED_KINDS.has(o.k)) {
        diagnostics.unknownK++
        continue
      }
      // id check — missing/empty id → counted as missingId, ignored
      if (typeof o.id !== 'string' || !o.id) {
        diagnostics.missingId++
        continue
      }
      // seq/ts sanity (optional but helps diagnostics — bad seq still counts as bad line)
      if (typeof o.seq !== 'number' || typeof o.ts !== 'number') {
        diagnostics.badLines++
        continue
      }
      events.push(o as unknown as UiEvent)
    }
    // stable order: seq asc (append order), but file already seq-ordered; sort to be safe
    events.sort((a, b) => a.seq - b.seq)
    return { events, diagnostics }
  } catch (err) {
    console.warn('[uiEvents] read failed:', err)
    return { events, diagnostics }
  }
}
