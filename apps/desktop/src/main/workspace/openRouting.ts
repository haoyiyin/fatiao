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

// ── #192: multi-root jail (session cwd OR the library root) ─────────────────

export type JailDecision =
  | { kind: 'ok'; abs: string; /** Which candidate root confined the path. */ root: string }
  | { kind: 'escape'; message: string }

/**
 * Pure jail for a renderer-supplied workspace path against a LIST of candidate
 * roots (issue-192-library-plan.md §Lane L2 work item 2).
 *
 * A slides project now lives at `library/slides/<projectId>` — outside any session
 * cwd — so a single-root jail would reject every Library-owned open. The caller
 * resolves the candidates (`[sessionCwd (when a sessionId was supplied),
 * libraryRoot]`; `libraryRoot` itself may be unknown, e.g. before data-root init)
 * and this function picks the FIRST root that contains the resolved path.
 *
 * A path under NO root is an escape (same user-visible meaning as today's single
 * `Path escapes session cwd` error, `E_WORKSPACE_NOT_A_PROJECT` at the caller).
 *
 * Pure: `resolve` is injected so a plain-node selfcheck can drive it.
 */
export function jailAgainstRoots(
  userPath: string,
  candidateRoots: readonly (string | undefined | null)[],
  resolve: (from: string, p: string) => string,
): JailDecision {
  // Reject `..`-style segments FIRST (same policy as the single-root jail:
  // `main/tools/browserTools.ts:jailPath`) — a bare resolve() would let `..`
  // smuggle a path under a root lexically.
  if (userPath.split(/[\\/]/).some((seg) => /^\.{1,2}[ .]*$/.test(seg))) {
    return { kind: 'escape', message: `Path escapes the workspace jail: ${userPath}` }
  }
  const seen = new Set<string>()
  for (const candidate of candidateRoots) {
    const root = candidate ? String(candidate) : ''
    if (!root) continue
    // Normalize the root through the injected `resolve` so containment compares
    // like-for-like: strip a trailing `/`+`.` segment first (resolve('x','.')
    // keeps it in the injected resolver), then any trailing separators.
    const normRoot = resolve(root, '.').replace(/[\\/]\.$/, '').replace(/[\\/]+$/, '')
    if (seen.has(normRoot)) continue
    seen.add(normRoot)
    const abs = resolve(root, userPath)
    if (abs === normRoot || abs.startsWith(normRoot + (normRoot.includes('\\') ? '\\' : '/'))) {
      return { kind: 'ok', abs, root: normRoot }
    }
  }
  return {
    kind: 'escape',
    message: `Path escapes the workspace jail (neither the session cwd nor the library root contains it): ${userPath}`,
  }
}
