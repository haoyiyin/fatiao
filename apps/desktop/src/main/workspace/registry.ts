/**
 * workspace/registry.ts — Lane L2: per-session workspace dev-server registry.
 *
 * Owns a `Map<sessionId + '\0' + absRoot, WorkspaceDevServer>` so that:
 *  - one project root never gets two dev servers (dedupe key includes the root),
 *  - a session changing/project-closing can tear down exactly its own servers,
 *  - app quit can `stopAll()`.
 *
 * App quit is coordinated centrally by `index.ts` via `stopAllWorkspaces()`
 * inside its bounded before-quit barrier. `registerWorkspaceQuitCleanup`
 * remains only as an explicit-registry compatibility hook for embedders/tests;
 * the real app's global singleton is never wired to a standalone listener.
 *
 * Pure wrt Electron at import time: the `app` object is only touched inside
 * `registerWorkspaceQuitCleanup`, so a plain-node selfcheck can import this
 * module without an Electron runtime.
 */

import { WorkspaceDevServer, type DevServerDeps } from './devServer'
import type { WorkspaceState } from './protocol'

const KEY_SEP = '\0'

export function registryKey(sessionId: string, absRoot: string): string {
  return sessionId + KEY_SEP + absRoot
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
   * Return the server for `(sessionId, absRoot)`, creating it on first use.
   * `deps` wins over the factory for this call; if neither is available the
   * creation throws (a registry entry with no deps is unusable).
   */
  getOrCreate(sessionId: string, absRoot: string, deps?: DevServerDeps): WorkspaceDevServer {
    const key = registryKey(sessionId, absRoot)
    const existing = this.servers.get(key)
    if (existing) return existing
    const resolved = deps ?? this.depsFactory?.()
    if (!resolved) {
      throw new Error('WorkspaceRegistry.getOrCreate: no deps (pass deps or setDepsFactory)')
    }
    const server = new WorkspaceDevServer({ deps: resolved, sessionId })
    this.servers.set(key, server)
    return server
  }

  get(sessionId: string, absRoot: string): WorkspaceDevServer | undefined {
    return this.servers.get(registryKey(sessionId, absRoot))
  }

  /** Drop entries for `sessionId` (optionally keeping one root). */
  async stopForSession(sessionId: string, keepRoot?: string): Promise<void> {
    const prefix = sessionId + KEY_SEP
    const targets: WorkspaceDevServer[] = []
    for (const [key, server] of this.servers) {
      if (!key.startsWith(prefix)) continue
      if (keepRoot !== undefined && key === registryKey(sessionId, keepRoot)) continue
      targets.push(server)
    }
    for (const server of targets) {
      await server.dispose()
      this.removeByInstance(server)
    }
  }

  /** Stop + drop ONE entry (e.g. tab closed). */
  async stop(sessionId: string, absRoot: string): Promise<void> {
    const key = registryKey(sessionId, absRoot)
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
 * Central quit-barrier entry point: await this from index.ts's before-quit
 * Promise.race so workspace dev servers finish disposing before app.quit().
 */
export async function stopAllWorkspaces(
  registry: WorkspaceRegistry = workspaceRegistry,
): Promise<void> {
  await registry.stopAll()
}

/**
 * Install an explicit-registry quit cleanup hook (tests / embedded registries).
 * The app-wide singleton is torn down by index.ts's central barrier, so calling
 * this with only an app (as workspace/ipc.ts does) is a no-op — no standalone
 * fire-and-forget listener in the real app.
 *
 * Returns an `unregister`, so a test can clean up the listener.
 */
export function registerWorkspaceQuitCleanup(
  app: QuitCleanableApp,
  registry?: WorkspaceRegistry,
): () => void {
  if (!registry) return () => {}
  const onBeforeQuit = (): void => {
    void registry.stopAll()
  }
  const eventName = 'before-quit'
  app.on(eventName as 'before-quit', onBeforeQuit)
  return () => {
    app.removeListener?.(eventName as 'before-quit', onBeforeQuit)
  }
}
