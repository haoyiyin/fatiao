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

export type WorkspaceMirror = {
  status: WorkspaceStatus
  port?: number
  url?: string
  tabId?: string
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
    tabId === prior.tabId
  ) {
    return prior
  }
  return { status, port, url, tabId }
}

export type WorkspaceStateAction = {
  root: string
  status?: WorkspaceStatus
  port?: number
  url?: string
  tabId?: string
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
  })
  if (merged === prior) return prev
  return { ...(prev ?? {}), [action.root]: merged }
}
