import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  SessionManager as SessionManagerCtor,
  buildContextEntries as buildContextEntriesFn,
  sessionEntryToContextMessages as sessionEntryToContextMessagesFn,
} from '@earendil-works/pi-coding-agent'

export interface PiSessionManagerExports {
  SessionManager: typeof SessionManagerCtor
  buildContextEntries: typeof buildContextEntriesFn
  sessionEntryToContextMessages: typeof sessionEntryToContextMessagesFn
}

let cached: Promise<PiSessionManagerExports> | null = null

/**
 * Load ONLY pi's lightweight session-manager exports without dragging in the full
 * @earendil-works/pi-coding-agent barrel (~4.3s ESM graph with babel/highlight.js/pi-tui).
 * Fast path uses flat out/main/modelRuntime.mjs (~30kB, <10ms); falls back to the
 * package barrel in dev/tsx runs where the built sibling does not exist.
 */
export function loadPiSessionManager(): Promise<PiSessionManagerExports> {
  if (cached) return cached
  cached = (async () => {
    const bundledPath = join(__dirname, 'modelRuntime.mjs')
    if (existsSync(bundledPath)) {
      const mod = (await import(pathToFileURL(bundledPath).href)) as Partial<PiSessionManagerExports>
      if (mod.SessionManager && mod.buildContextEntries && mod.sessionEntryToContextMessages) {
        return mod as PiSessionManagerExports
      }
    }
    const pi = await import('@earendil-works/pi-coding-agent')
    return {
      SessionManager: pi.SessionManager,
      buildContextEntries: pi.buildContextEntries,
      sessionEntryToContextMessages: pi.sessionEntryToContextMessages,
    }
  })()
  return cached
}
