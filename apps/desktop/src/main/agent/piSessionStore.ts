import { mkdirSync, readdirSync, renameSync } from 'fs'
import { join, relative, resolve, basename } from 'path'
import type { SessionManager } from '@earendil-works/pi-coding-agent'

export function resolvePiSessionDir(sessionCwd: string): string {
  return join(sessionCwd, 'pi-sessions')
}

/**
 * Re-derive the in-memory agent context after an edit-and-rerun leaf move.
 *
 * `SessionManager.branch()/resetLeaf()` only move the FILE leaf pointer. The
 * LLM context is `agent.state.messages` (the agent appends to that array and
 * sends it verbatim), so a RESIDENT session that is only re-pointed keeps
 * replaying the abandoned turn(s): the edited-away content still influences
 * every later prompt in that session (and the model can repeat an answer it
 * already gave before the edit). pi's own `navigateTree` performs exactly
 * these two lines; do not move a leaf without them.
 */
export function rederiveAgentContext(
  session: { agent?: { state?: { messages: unknown } } } | null | undefined,
  manager: SessionManager,
): void {
  const state = session?.agent?.state
  // No session to update (caller had nothing resident) — nothing to do, and
  // nothing to fail. The failure mode this guards against only exists when a
  // live session must be re-pointed.
  if (!state) return
  try {
    state.messages = manager.buildSessionContext().messages
  } catch (err) {
    // FAIL CLOSED. Continuing here would silently reproduce the bug this helper
    // exists to fix (the edited-away turn keeps influencing every later prompt),
    // so the run must abort with a diagnosable error instead of answering from a
    // context the user believes they replaced. Both call sites surface this as
    // a normal run error (inproc: executeGoal try/catch; sandbox: runGoal
    // rejection → `fatal` frame), so the process stays alive.
    console.error('[piSessionStore] re-derive agent context failed:', err)
    throw new Error(
      `edit-and-rerun: could not rebuild the session context (${err instanceof Error ? err.message : String(err)})`,
    )
  }
}

export type LastUserEntry =
  | { kind: 'none' }
  | { kind: 'root' }
  | { kind: 'branch'; parentId: string }

/**
 * Find the last (nearest-leaf) role=user message on the current leaf path.
 * - 'branch': the user entry has a parent — branch() there and append the
 *   edited turn as the original's sibling.
 * - 'root': the user entry is the root (parentId null) — resetLeaf() to
 *   re-edit the first user message as a new root.
 * - 'none': no prior user entry — caller should run normally.
 */
export function findLastUserEntryParentId(manager: SessionManager): LastUserEntry {
  // getBranch() walks leaf→root then reverses, so path is root→leaf. Scan
  // backward to find the user turn nearest the leaf (past compaction/branch
  // summary/custom entries on the path are skipped by the type guard).
  const path = manager.getBranch()
  for (let i = path.length - 1; i >= 0; i--) {
    const entry = path[i]
    if (entry.type === 'message' && entry.message.role === 'user') {
      return entry.parentId === null
        ? { kind: 'root' }
        : { kind: 'branch', parentId: entry.parentId }
    }
  }
  return { kind: 'none' }
}

/**
 * Open a disk-backed session manager for the given session CWD.
 * If piSessionDir is provided, use it directly (still mkdir).
 * Guard: if both sessionCwd and piSessionDir are provided, assert
 * piSessionDir is under sessionCwd (path.relative must not contain '..').
 */
export async function openPiSessionManager(sessionCwd: string, piSessionDir?: string): Promise<SessionManager> {
  // Phase 1 peel: pi is ESM-only — dynamic import; require() would throw ERR_REQUIRE_ESM.
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const dir = piSessionDir ?? resolvePiSessionDir(sessionCwd)

  // ponytail: skip containment check when sessionCwd is empty/root; 
  // on Windows normalized drives may misalign — only warn.
  if (piSessionDir && sessionCwd) {
    const rel = relative(resolve(sessionCwd), resolve(piSessionDir))
    if (rel.startsWith('..')) {
      // not under sessionCwd — log and fall back to default
      console.warn(`[fatiao] piSessionDir ${piSessionDir} not under sessionCwd ${sessionCwd}, falling back`)
      return await openPiSessionManager(sessionCwd)
    }
  }

  mkdirSync(dir, { recursive: true })
  try {
    return SessionManager.continueRecent(sessionCwd, dir)
  } catch (_e) {
    // Quarantine corrupt jsonl so it stops winning the mtime race
    try {
      const ts = Date.now()
      for (const entry of readdirSync(dir)) {
        if (entry.endsWith('.jsonl')) {
          const src = join(dir, entry)
          const dst = join(dir, `${entry}.corrupt.${ts}`)
          renameSync(src, dst)
          console.warn(`[piSessionStore] quarantined corrupt session file: ${entry} → ${basename(dst)}`)
        }
      }
    } catch (quarantineErr) {
      console.warn('[piSessionStore] failed to quarantine corrupt files:', quarantineErr)
    }
    return SessionManager.create(sessionCwd, dir)
  }
}
