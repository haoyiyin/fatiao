import { mkdirSync, readdirSync, renameSync } from 'fs'
import { join, relative, resolve, basename } from 'path'
import { SessionManager } from '@earendil-works/pi-coding-agent'

export function resolvePiSessionDir(sessionCwd: string): string {
  return join(sessionCwd, 'pi-sessions')
}

/**
 * Open a disk-backed session manager for the given session CWD.
 * If piSessionDir is provided, use it directly (still mkdir).
 * Guard: if both sessionCwd and piSessionDir are provided, assert
 * piSessionDir is under sessionCwd (path.relative must not contain '..').
 */
export function openPiSessionManager(sessionCwd: string, piSessionDir?: string): SessionManager {
  const dir = piSessionDir ?? resolvePiSessionDir(sessionCwd)

  // ponytail: skip containment check when sessionCwd is empty/root; 
  // on Windows normalized drives may misalign — only warn.
  if (piSessionDir && sessionCwd) {
    const rel = relative(resolve(sessionCwd), resolve(piSessionDir))
    if (rel.startsWith('..')) {
      // not under sessionCwd — log and fall back to default
      console.warn(`[fatiao] piSessionDir ${piSessionDir} not under sessionCwd ${sessionCwd}, falling back`)
      return openPiSessionManager(sessionCwd)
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
