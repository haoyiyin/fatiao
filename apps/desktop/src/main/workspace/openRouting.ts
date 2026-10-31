/**
 * workspace/openRouting.ts — Lane L3: PURE open-routing decision table.
 *
 * This is the only file in lane L3 that a plain-node selfcheck can import
 * directly: it imports the frozen `./protocol` seam (pure: no electron, no fs)
 * and nothing else. The electron-bound orchestration lives in `./ipc.ts` and is
 * exercised by the integration owner instead.
 *
 * Division of responsibility (PLAN §5 / RULING R4):
 *  - THE JAIL HAPPENS BEFORE THIS MODULE. The caller (L4) resolves the
 *    renderer-supplied `path` against the session cwd
 *    (`main/session/store.ts:resolveSessionCwd`) and passes an already-jailed
 *    absolute path. `decideOpen` therefore NEVER walks outside `jailAbs`'s own
 *    ancestor chain — `findProjectRoot` starts at `jailAbs` (or its parent when
 *    it is a file) and climbs at most `PROJECT_ANCHOR_MAX_DEPTH` levels. If the
 *    session cwd itself is not an open-slide project, a project above it is NOT
 *    reachable, by construction.
 *  - `decideOpen` answers only "what should `workspace:open` do with this
 *    already-jailed path?".
 *
 * Decision table (`format` is the caller's artifact format, if any):
 *   project root (or any file/dir INSIDE a project) → { kind:'workspace', root }
 *   legacy deck/html artifact                      → { kind:'unsupported', E_…_UNSUPPORTED_ARTIFACT }
 *   anything else                                  → { kind:'file', abs }   (shell.openPath)
 *
 * The `reject` and `jail` variants exist so callers can share one `OpenDecision`
 * union end-to-end. `decideOpen` itself never returns `reject`/`jail`: `reject`
 * is produced by `ipc.ts` when no project is found and the input has no
 * non-project meaning, `jail` by L4 when the path escapes the session cwd.
 */

import {
  PROJECT_ANCHOR_MAX_DEPTH,
  WorkspaceErrorCode,
  findProjectRoot,
  type ExistsFn,
} from './protocol'

export type OpenDecision =
  | { kind: 'workspace'; root: string }
  | { kind: 'file'; abs: string }
  | { kind: 'unsupported'; fatiaoCode: 'E_WORKSPACE_UNSUPPORTED_ARTIFACT'; message: string }
  | { kind: 'reject'; fatiaoCode: 'E_WORKSPACE_NOT_A_PROJECT'; message: string }
  | { kind: 'jail'; message: string }

/** Fallback copy for `unsupported`; the renderer renders `output.workspace.*`. */
const UNSUPPORTED_MESSAGE =
  'Legacy slide artifacts (single-file HTML / deck) are no longer supported by the new editor. Regenerate with the workspace.'

export type DecideOpenOpts = {
  /** Directory test injected alongside `exists`; defaults to "assume dir". */
  isDir?: (absPath: string) => boolean
}

/**
 * Decide how `workspace:open` should treat an already-jailed absolute path.
 *
 * @param jailAbs absolute path already confined to the session cwd by the caller
 * @param format  the artifact format the path came from, when known
 * @param exists  existence oracle (injected; the real caller passes `existsSync`)
 * @param opts    optional `isDir` refinement for the ancestor walk
 */
export function decideOpen(
  jailAbs: string,
  format: string | undefined,
  exists: ExistsFn,
  opts: DecideOpenOpts = {},
): OpenDecision {
  // 1) Project criterion WINS, even when `jailAbs` points at a file inside a
  //    project (RULING R4: open-slide.config.ts AND slides/ is the ONLY rule).
  const root = findProjectRoot(jailAbs, exists, {
    isDir: opts.isDir,
    maxDepth: PROJECT_ANCHOR_MAX_DEPTH,
  })
  if (root) return { kind: 'workspace', root }

  // 2) No project. Legacy single-file deck/html artifacts are now unsupported.
  if (format === 'deck' || format === 'html') {
    return {
      kind: 'unsupported',
      fatiaoCode: WorkspaceErrorCode.UNSUPPORTED_ARTIFACT,
      message: UNSUPPORTED_MESSAGE,
    }
  }

  // 3) Anything else keeps today's behavior: hand the absolute path back so the
  //    orchestrator can `shell.openPath` it.
  return { kind: 'file', abs: jailAbs }
}

/**
 * The dev-server URL to actually open for a jailed path.
 *
 * The server root renders the gallery, whose cards are page-1 previews of each slide; capturing it
 * would export the wrong pages (one preview per slide, never the deck). When the path lies inside a
 * slide folder (`<root>/slides/<id>/…`) open the editor route `/s/<id>`, which renders that deck's
 * pages. Falls back to `baseUrl` for anything else (project root, `open-slide.config.ts`, …).
 */
export function slideRouteUrl(baseUrl: string, jailAbs: string): string {
  const norm = String(jailAbs ?? '').replace(/\\/g, '/')
  const m = /\/slides\/([^/]+)(?:\/|$)/.exec(norm.endsWith('/') ? norm : norm + '/')
  const id = m ? m[1] : ''
  if (!id || id.startsWith('.')) return baseUrl
  return `${baseUrl.replace(/\/+$/, '')}/s/${encodeURIComponent(id)}`
}
