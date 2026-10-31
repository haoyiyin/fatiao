/**
 * workspace/registry.ts — per-PROJECT-root workspace dev-server registry (#192).
 *
 * Issue #192 moved slides projects out of the session tree (`dataRoot/library/slides/<id>`)
 * and made artifacts outlive sessions, so the dev-server layer can no longer key a
 * running server by `sessionId + root`: a Library-opened project has NO session, and
 * two sessions can reference the same library project root. The registry is therefore
 * keyed by the ABSOLUTE PROJECT ROOT ALONE (`registryKey(root)`); the session id
 * became an optional HINT (`ownerSessionId`, first opener) carried on the state for
 * the renderer store mirror and diagnostics only.
 *
 * Consequences (all deliberate, see issue-192-library-plan.md §Lane L2):
 *  - one project root never gets two dev servers — enforced by the root key itself;
 *  - a session delete tears down only the roots it owns (`stopForSession` filters by
 *    `ownerSessionId`, keeping `keepRoot`);
 *  - `stopAll()` on quit is unchanged and idempotent.
 *
 * `registerWorkspaceQuitCleanup(app)` installs the `before-quit` → `stopAll()`
 * hook. It is IMPLEMENTED here but deliberately NOT wired into
 * `apps/desktop/src/main/index.ts` by this lane — `workspace/ipc.ts`'s
 * `registerWorkspaceIpc` is the single wiring point. There must be exactly one
 * `before-quit` hooker for this registry; if the integration owner wires it
 * elsewhere too, the second wire is a no-op hazard, not a correctness bug
 * (`stopAll` is idempotent).
 *
 * Pure wrt Electron at import time: the `app` object is only touched inside
 * `registerWorkspaceQuitCleanup`, so a plain-node selfcheck can import this
 * module without an Electron runtime.
 */

import { WorkspaceDevServer, type DevServerDeps } from './devServer'
import type { WorkspaceState } from './protocol'

const KEY_SEP = '\0'

/**
 * THE registry key: the absolute project root alone. The `\0` padding keeps the
 * key a string distinct from a bare path (and keeps old `(sessionId, root)` keys
 * from ever colliding with the new format).
 */
export function registryKey(absRoot: string): string {
  return KEY_SEP + absRoot
}

/** Minimal slice of Electron's `app` this registry needs. */
export type QuitCleanableApp = {
  on(event: 'before-quit', listener: () => void): unknown
  removeListener?(event: 'before-quit', listener: () => void): unknown
}

export class WorkspaceRegistry {
  private readonly servers = new Map<string, WorkspaceDevServer>()

  private depsFactory: (() => DevServerDeps) | null

  constructor(depsFactory: (() => DevServerDeps) | null = null) {
    this.depsFactory = depsFactory
  }

  /** Override the per-server deps factory (integration / tests). */
  setDepsFactory(factory: () => DevServerDeps): void {
    this.depsFactory = factory
  }

  /**
   * Return the server for `absRoot`, creating it on first use.
   * `deps` wins over the factory for this call; if neither is available the
   * creation throws (a registry entry with no deps is unusable).
   *
   * `ownerSessionId` is the optional first-opener hint: it is stamped on the
   * dev server (and therefore on every `WorkspaceState` push) so the renderer
   * can mirror the tab under a session, but it does NOT take part in the key —
   * a second open with a different (or missing) session reuses the SAME server.
   */
  getOrCreate(absRoot: string, deps?: DevServerDeps, ownerSessionId?: string): WorkspaceDevServer {
    const key = registryKey(absRoot)
    const existing = this.servers.get(key)
    if (existing) return existing
    const resolved = deps ?? this.depsFactory?.()
    if (!resolved) {
      throw new Error('WorkspaceRegistry.getOrCreate: no deps (pass deps or setDepsFactory)')
    }
    const server = new WorkspaceDevServer({ deps: resolved, sessionId: ownerSessionId ?? '' })
    this.servers.set(key, server)
    return server
  }

  /**
   * Lookup by absolute root. LEGACY SIGNATURE COMPAT: pre-#192 callers may still
   * pass `(sessionId, root)` — the session argument is accepted and IGNORED (the
   * registry is keyed by the root alone; that ignore IS the #192 contract). Such
   * call sites should migrate to one-arg form (see lane report BLOCKERs).
   */
  get(absRoot: string, legacySessionId?: string): WorkspaceDevServer | undefined {
    void legacySessionId
    return this.servers.get(registryKey(absRoot))
  }

  /**
   * Tear down the dev servers a session OWNED (its ownerSessionId matches) and
   * return the roots that were stopped. `keepRoot` survives (e.g. the project
   * the session is being renamed into / is still showing).
   *
   * Issue #192: a session delete must no longer kill a Library-opened project's
   * server that a DIFFERENT (or no) session opened — only the roots this session
   * itself started.
   */
  async stopForSession(sessionId: string, keepRoot?: string): Promise<string[]> {
    const targets: { key: string; server: WorkspaceDevServer; root: string }[] = []
    for (const [key, server] of this.servers) {
      if (server.getState().sessionId !== sessionId) continue
      if (keepRoot !== undefined && key === registryKey(keepRoot)) continue
      targets.push({ key, server, root: key.slice(KEY_SEP.length) })
    }
    const stoppedRoots: string[] = []
    for (const target of targets) {
      await target.server.dispose()
      this.servers.delete(target.key)
      stoppedRoots.push(target.root)
    }
    return stoppedRoots
  }

  /** Stop + drop ONE root (e.g. tab closed). Idempotent. Legacy 2-arg form tolerated (ignored). */
  async stop(absRoot: string, legacySessionId?: string): Promise<void> {
    void legacySessionId
    const key = registryKey(absRoot)
    const server = this.servers.get(key)
    if (!server) return
    await server.dispose()
    this.servers.delete(key)
  }

  /** Stop + drop every entry. Idempotent. */
  async stopAll(): Promise<void> {
    const all = [...this.servers.values()]
    this.servers.clear()
    await Promise.all(all.map((s) => s.dispose()))
  }

  getAll(): WorkspaceState[] {
    return [...this.servers.values()].map((s) => s.getState())
  }

  /** Roots of every live registry entry (integration / diagnostics). */
  getAllRoots(): string[] {
    return [...this.servers.keys()].map((k) => k.slice(KEY_SEP.length))
  }

  get size(): number {
    return this.servers.size
  }

  /** Testing/teardown helper: drop a server by identity. */
  private removeByInstance(server: WorkspaceDevServer): void {
    for (const [key, value] of this.servers) {
      if (value === server) {
        this.servers.delete(key)
        return
      }
    }
  }
}

/** Process-wide singleton used by integration. */
export const workspaceRegistry = new WorkspaceRegistry()

/**
 * Install the app-quit cleanup. NOTE: the single wiring point is
 * `workspace/ipc.ts`'s `registerWorkspaceIpc` (see header).
 *
 * Returns an `unregister`, so a test can clean up the listener.
 */
export function registerWorkspaceQuitCleanup(
  app: QuitCleanableApp,
  registry: WorkspaceRegistry = workspaceRegistry,
): () => void {
  const onBeforeQuit = (): void => {
    void registry.stopAll()
  }
  app.on('before-quit', onBeforeQuit)
  return () => {
    app.removeListener?.('before-quit', onBeforeQuit)
  }
}
