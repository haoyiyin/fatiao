/**
 * workspaceMirror.ts — pure merge for the renderer-side `session.workspaces[root]` mirror.
 *
 * Split out of `SessionContext.tsx` so `workspaceMirror.selfcheck.mjs` can prove the one
 * invariant the real-machine E2E broke: the dev server can report a DIFFERENT port than the one
 * we asked for (5173 in use → 5174). The reported value must end up in the mirror, and an early
 * `starting` push — which carries the *requested* port but no url — must never wipe it.
 *
 * `undefined` patch fields leave the prior value untouched; that is what lets the reported port
 * replace the requested one without a later partial push dropping the url.
 */
export type WorkspaceStatus =
  | 'probing'
  | 'starting'
  | 'ready'
  | 'crashed'
  | 'stopped'
  | 'unavailable'

/** What the main process composed on a failure (`WorkspaceState['lastError']`). */
export type WorkspaceLastError = { message: string; fatiaoCode?: string }

export type WorkspaceMirror = {
  status: WorkspaceStatus
  port?: number
  url?: string
  tabId?: string
  /** Carried so a `crashed` panel can print the real reason (D3); undefined leaves the prior. */
  lastError?: WorkspaceLastError
  /** Crash-restart counter from main, shown as `output.workspace.restarts {n}`. */
  restarts?: number
}

export type WorkspaceMirrorFields = {
  status: WorkspaceStatus
  port?: number
  url?: string
  tabId?: string
}

/**
 * Read one session's mirror with the FULL mirror type (`lastError` / `restarts` included).
 * `types/session.ts` types `Session.workspaces` with the four original fields and is outside
 * this lane's file set, so the read is asserted here instead of widening that record.
 */
export function workspaceMirrorOf(
  workspaces: Record<string, WorkspaceMirrorFields> | undefined,
  root: string,
): WorkspaceMirror | undefined {
  return workspaces?.[root] as WorkspaceMirror | undefined
}

/**
 * Value equality for `lastError`. Every IPC push deserializes a FRESH object, so identity
 * comparison alone would make the mirror (and the React subtree it feeds) change on every
 * tick — the same re-render storm the idempotence gate below exists to prevent.
 */
function sameLastError(a: WorkspaceLastError | undefined, b: WorkspaceLastError | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.message === b.message && a.fatiaoCode === b.fatiaoCode
}

export type WorkspaceMirrorPatch = Partial<WorkspaceMirror>

export function mergeWorkspaceMirror(
  prior: WorkspaceMirror | undefined,
  patch: WorkspaceMirrorPatch,
): WorkspaceMirror {
  const base: WorkspaceMirror = prior ?? { status: 'starting' }
  const status = patch.status !== undefined ? patch.status : base.status
  const port = patch.port !== undefined ? patch.port : base.port
  const url = patch.url !== undefined ? patch.url : base.url
  const tabId = patch.tabId !== undefined ? patch.tabId : base.tabId
  const rawLastError = patch.lastError !== undefined ? patch.lastError : base.lastError
  // Keep the PRIOR reference when the reason did not change: see `sameLastError`. Without this
  // the `lastError` identity churn defeats the idempotence gate and re-renders the panel.
  const lastError = sameLastError(rawLastError, base.lastError) ? base.lastError : rawLastError
  const restarts = patch.restarts !== undefined ? patch.restarts : base.restarts
  // Idempotence gate: an unchanged mirror returns the PRIOR reference, not a new
  // object. A redundant `workspace:state` push must not change the store's
  // identity, or it re-renders the panel, re-creates `dispatch`, and re-fires the
  // effect that issued the IPC — the ~37 pushes/s storm (see SessionContext
  // `ui/updateWorkspaceState` and WorkspacePanel/ArtifactEditorShell effects).
  if (
    prior !== undefined &&
    status === prior.status &&
    port === prior.port &&
    url === prior.url &&
    tabId === prior.tabId &&
    restarts === prior.restarts &&
    sameLastError(lastError, prior.lastError)
  ) {
    return prior
  }
  return { status, port, url, tabId, lastError, restarts }
}

export type WorkspaceStateAction = {
  root: string
  status?: WorkspaceStatus
  port?: number
  url?: string
  tabId?: string
  lastError?: WorkspaceLastError
  restarts?: number
}

/**
 * Pure reducer for the `ui/updateWorkspaceState` slice: given one session's
 * `workspaces` map and a state patch, return the NEXT map — or the SAME map
 * reference when nothing changed. Extracted from `SessionContext.tsx` so the
 * plain-node selfcheck can drive it directly (the TSX cannot be imported).
 *
 * The same-reference return is the whole point: the reducer must then return the
 * same top-level STATE object (see the caller), so React bails out and duplicate
 * pushes cost nothing.
 */
export function applyWorkspaceState(
  prev: Record<string, WorkspaceMirror> | undefined,
  action: WorkspaceStateAction,
): Record<string, WorkspaceMirror> | undefined {
  const prior = prev?.[action.root]
  if (!prior && action.status === undefined) return prev
  const merged = mergeWorkspaceMirror(prior, {
    status: action.status,
    port: action.port,
    url: action.url,
    tabId: action.tabId,
    lastError: action.lastError,
    restarts: action.restarts,
  })
  if (merged === prior) return prev
  return { ...(prev ?? {}), [action.root]: merged }
}
