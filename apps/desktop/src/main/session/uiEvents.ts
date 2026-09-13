import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveSessionAbsolutePath, getSessionEntry } from './store'

export const UI_EVENTS_VERSION = 1 as const
export const UI_EVENTS_FILENAME = 'ui-events.jsonl'
export const UI_EVENTS_MAX_PATCH_BYTES = 64 * 1024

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

    // Compute next seq — scan existing max (append-only, small file typical)
    let nextSeq = 1
    const fp = uiEventsPath(abs)
    if (existsSync(fp)) {
      try {
        const raw = readFileSync(fp, 'utf8')
        const lines = raw.split('\n')
        let maxSeq = 0
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const obj = JSON.parse(line) as { seq?: unknown }
            if (typeof obj.seq === 'number' && Number.isFinite(obj.seq)) {
              if (obj.seq > maxSeq) maxSeq = obj.seq
            }
          } catch {
            // bad line — ignore for seq calc
          }
        }
        nextSeq = maxSeq + 1
      } catch {
        // read failure → start at 1 (best-effort); still append
      }
    }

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
    return { ok: true, seq: nextSeq }
  } catch (err) {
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
