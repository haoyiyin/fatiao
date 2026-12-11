import { loadPiSessionManager } from '../agent/piSessionLoader'
/**
 * search/transcripts.ts — discovery + read of pi transcripts for the host search
 * index (issue #233 §2). Discovery reuses session identity (`store.ts`) and the
 * current/legacy directory names (`sessionLayout.ts`). The READ path reuses the
 * renderer's own mapping (`mapAgentMessages` + pi entry ids), so an indexed
 * message id is the same id the chat renders — which is what makes
 * jump-to-message land on the exact row. No electron of its own; `SessionManager`
 * is imported lazily inside the reader.
 */
import { readdirSync, statSync, existsSync } from 'fs'
import { dirname, join } from 'path'
import { resolveTranscriptDir } from '../session/sessionLayout'
import { listIndexEntries, resolveSessionAbsolutePath } from '../session/store'
import { mapAgentMessages } from '../sessionIpc'

export interface TranscriptFile {
  filePath: string
  sessionDir: string
  sessionId: string
  mtimeMs: number
  size: number
}

export interface IndexedMessage {
  id: string
  role: string
  text: string
  createdAt: number
}

const LEGACY_DIR = 'pi-sessions'

function filesIn(dir: string): string[] {
  try {
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f))
  } catch {
    return []
  }
}

/** Current + legacy transcript dirs of one session folder (both may exist). */
function transcriptDirsOf(sessionDir: string): string[] {
  const primary = resolveTranscriptDir(sessionDir)
  return [...new Set([primary, join(dirname(primary), LEGACY_DIR)])]
}

/**
 * One transcript file per session (the newest across current + legacy dirs), the
 * same file `session:loadTranscript` opens. A session with no transcript is
 * skipped. Unreadable folders are ignored, never fatal.
 */
export function discoverTranscriptFiles(): TranscriptFile[] {
  const out: TranscriptFile[] = []
  let entries: ReturnType<typeof listIndexEntries> = []
  try {
    entries = listIndexEntries()
  } catch {
    return out
  }
  for (const entry of entries) {
    let abs: string | null = null
    try {
      abs = resolveSessionAbsolutePath(entry.sessionId)
    } catch {
      abs = null
    }
    if (!abs) continue
    let newest: TranscriptFile | null = null
    for (const dir of transcriptDirsOf(abs)) {
      for (const filePath of filesIn(dir)) {
        try {
          const st = statSync(filePath)
          const candidate: TranscriptFile = {
            filePath,
            sessionDir: abs,
            sessionId: entry.sessionId,
            mtimeMs: Math.floor(st.mtimeMs),
            size: st.size,
          }
          if (!newest || candidate.mtimeMs > newest.mtimeMs) newest = candidate
        } catch {
          /* vanished mid-scan */
        }
      }
    }
    if (newest) out.push(newest)
  }
  return out
}

/** Project one transcript to indexable rows; [] when pi cannot open it. */
export async function readTranscriptMessages(file: TranscriptFile): Promise<IndexedMessage[]> {
  const transcriptDir = dirname(file.filePath)
  try {
    const { SessionManager, buildContextEntries, sessionEntryToContextMessages } = await loadPiSessionManager()
    let infos = await SessionManager.list(file.sessionDir, transcriptDir)
    // Moved/copied data root (or macOS /tmp vs /private/tmp): a transcript whose
    // header still records its ORIGINAL cwd is filtered out by `list`. The
    // transcript dir is dedicated to this one session, so listAll over it is the
    // right answer when the cwd match came back empty.
    if (infos.length === 0 && typeof SessionManager.listAll === 'function') {
      infos = await SessionManager.listAll(transcriptDir)
    }
    if (!infos.length) return []
    infos.sort((a, b) => b.modified.getTime() - a.modified.getTime())
    const sm = SessionManager.open(infos[0].path, transcriptDir, file.sessionDir)
    const ctx = sm.buildSessionContext()
    let entryIds: string[] | undefined
    try {
      const entries = sm.getEntries()
      const byId = new Map(entries.map((e) => [e.id, e]))
      const ids: string[] = []
      for (const entry of buildContextEntries(entries, sm.getLeafId(), byId)) {
        const n = sessionEntryToContextMessages(entry).length
        for (let i = 0; i < n; i++) ids.push(entry.id)
      }
      if (ids.length === ctx.messages.length) entryIds = ids
    } catch {
      entryIds = undefined
    }
    const rows = mapAgentMessages(ctx.messages as unknown[], entryIds)
    const out: IndexedMessage[] = []
    for (const r of rows) {
      if (r.role !== 'user' && r.role !== 'assistant') continue
      const text = typeof r.content === 'string' ? r.content : ''
      if (!text.trim()) continue
      out.push({
        id: r.entryId ?? r.id,
        role: r.role,
        text,
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
      })
    }
    return out
  } catch {
    return []
  }
}
