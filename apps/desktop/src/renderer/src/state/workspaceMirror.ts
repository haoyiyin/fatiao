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
  const next: WorkspaceMirror = { ...(prior ?? { status: 'starting' }) }
  if (patch.status !== undefined) next.status = patch.status
  if (patch.port !== undefined) next.port = patch.port
  if (patch.url !== undefined) next.url = patch.url
  if (patch.tabId !== undefined) next.tabId = patch.tabId
  return next
}
