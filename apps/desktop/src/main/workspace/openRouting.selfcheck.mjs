#!/usr/bin/env node
/**
 * openRouting.selfcheck.mjs — Lane L3 gate (pure routing table).
 *
 * Run:
 *   node apps/desktop/src/main/workspace/openRouting.selfcheck.mjs
 *
 * Plain node + typeless ESM. `openRouting.ts` imports only the frozen, pure
 * `./protocol` seam (no electron, no fs), so it loads directly here. The
 * extensionless `./protocol` import inside `openRouting.ts` is mapped to `.ts`
 * by the `registerHooks` shim below (same trick as `toolchain.selfcheck.mjs`;
 * node_modules is excluded so package-internal relative requires keep working).
 *
 * Every matrix row has a PASS assertion AND a paired negative control (a
 * deliberately-wrong expectation that must be FALSE). A source-level mutation
 * (make `decideOpen` return `file` for deck) makes this selfcheck exit 1 — see
 * the lane report §2 for the raw failing output.
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { decideOpen, slideRouteUrl, jailAgainstRoots } = await import('./openRouting.ts')
const { PROJECT_ANCHOR_MAX_DEPTH, PROJECT_CONFIG_FILE, PROJECT_SLIDES_DIR, WorkspaceErrorCode } =
  await import('./protocol.ts')

// ── assertions ──────────────────────────────────────────────────────────────
let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}
/** Negative control: `wrong` is a deliberately-wrong expectation; it MUST be false. */
function neg(label, wrong) {
  check(`NEG ${label}`, wrong === false || wrong === undefined)
}

// ── virtual filesystem (no real fs; paths use '/') ──────────────────────────
function mkFs(files, dirs) {
  const fileSet = new Set(files)
  const dirSet = new Set(dirs)
  return {
    exists: (p) => fileSet.has(p) || dirSet.has(p),
    isDir: (p) => dirSet.has(p),
  }
}

const CFG = PROJECT_CONFIG_FILE
const SLIDES = PROJECT_SLIDES_DIR

// ── 1. project root directory → workspace ───────────────────────────────────
{
  const fs = mkFs(
    [`/proj/${CFG}`, `/proj/${SLIDES}/cover.html`],
    ['/proj', `/proj/${SLIDES}`],
  )
  const d = decideOpen('/proj', undefined, fs.exists, { isDir: fs.isDir })
  check("1 project root dir → kind 'workspace'", d.kind === 'workspace')
  check("1 project root dir → root === '/proj'", d.kind === 'workspace' && d.root === '/proj')
  neg('1 project root dir must NOT be a file', d.kind === 'file')
  neg("1 project root dir must NOT be 'reject'", d.kind === 'reject')
}

// ── 2. a FILE inside a project → workspace (project criterion wins) ─────────
{
  const fs = mkFs(
    [`/proj/${CFG}`, `/proj/${SLIDES}/x/index.tsx`],
    ['/proj', `/proj/${SLIDES}`, `/proj/${SLIDES}/x`],
  )
  const d = decideOpen('/proj/slides/x/index.tsx', undefined, fs.exists, { isDir: fs.isDir })
  check("2 project file → kind 'workspace'", d.kind === 'workspace')
  check("2 project file → root === '/proj'", d.kind === 'workspace' && d.root === '/proj')
  neg('2 project file must NOT be a file decision', d.kind === 'file')
}

// ── 2b. same file, format 'html' — project STILL wins over the legacy branch ──
{
  const fs = mkFs(
    [`/proj/${CFG}`, `/proj/${SLIDES}/x/index.tsx`],
    ['/proj', `/proj/${SLIDES}`, `/proj/${SLIDES}/x`],
  )
  const d = decideOpen('/proj/slides/x/index.tsx', 'html', fs.exists, { isDir: fs.isDir })
  check("2b format:html inside a project → STILL 'workspace'", d.kind === 'workspace')
  neg('2b an html artifact inside a project must NOT be unsupported', d.kind === 'unsupported')
}

// ── 3. plain non-project files → shell.openPath (kind 'file') ───────────────
{
  const fs = mkFs(['/elsewhere/readme.md', '/elsewhere/page.html'], ['/elsewhere'])
  const md = decideOpen('/elsewhere/readme.md', undefined, fs.exists, { isDir: fs.isDir })
  check("3 plain .md → kind 'file'", md.kind === 'file')
  check("3 plain .md → abs unchanged", md.kind === 'file' && md.abs === '/elsewhere/readme.md')
  neg('3 plain .md must NOT be workspace', md.kind === 'workspace')

  const html = decideOpen('/elsewhere/page.html', undefined, fs.exists, { isDir: fs.isDir })
  check("3 plain .html (no project) → kind 'file'", html.kind === 'file')
  neg('3 plain .html must NOT be unsupported without the deck/html format hint', html.kind === 'unsupported')
}

// ── 4. legacy deck/html FORMAT artifacts (no project) → unsupported ──────────
{
  const fs = mkFs(['/elsewhere/old.html'], ['/elsewhere'])
  for (const format of ['deck', 'html']) {
    const d = decideOpen('/elsewhere/old.html', format, fs.exists, { isDir: fs.isDir })
    check(`4 format:${format} → kind 'unsupported'`, d.kind === 'unsupported')
    check(
      `4 format:${format} → E_WORKSPACE_UNSUPPORTED_ARTIFACT`,
      d.kind === 'unsupported' && d.fatiaoCode === WorkspaceErrorCode.UNSUPPORTED_ARTIFACT,
    )
    check(`4 format:${format} → carries a non-empty fallback message`, d.kind === 'unsupported' && d.message.length > 0)
    neg(`4 format:${format} must NOT fall through to 'file'`, d.kind === 'file')
  }
}

// ── 5. ancestor walk cap: a project ABOVE the 32-level budget is NOT found ───
{
  // Build a start path 40 levels below a project root: the project is beyond
  // PROJECT_ANCHOR_MAX_DEPTH, so findProjectRoot must give up (never "jailbreak"
  // to it). This is the "越出 start 的 maxDepth" scenario used by the jail test.
  const projRoot = '/deep/proj'
  const dirs = [projRoot, `${projRoot}/${SLIDES}`]
  const files = [`${projRoot}/${CFG}`, `${projRoot}/${SLIDES}/cover.html`]
  let cur = projRoot
  for (let i = 0; i < 40; i++) {
    cur = `${cur}/d${i}`
    dirs.push(cur)
  }
  const startFile = `${cur}/leaf.md`
  files.push(startFile)
  const fs = mkFs(files, dirs)

  const d = decideOpen(startFile, undefined, fs.exists, { isDir: fs.isDir })
  check('5 start is > maxDepth below the project → NOT workspace', d.kind !== 'workspace')
  check("5 over-budget project → falls back to 'file'", d.kind === 'file')
  neg('5 over-budget ancestor must NOT be treated as the project root', d.kind === 'workspace')

  // Positive control in the same tree: a start point INSIDE the budget is found.
  const nearDir = `${projRoot}/${SLIDES}`
  const near = decideOpen(`${nearDir}/cover.html`, undefined, fs.exists, { isDir: fs.isDir })
  check('5b start within budget → workspace found', near.kind === 'workspace' && near.root === projRoot)

  // Budget sanity: 40 > cap, and the cap is what stops the walk.
  check('5c walk budget is the frozen 32', PROJECT_ANCHOR_MAX_DEPTH === 32)
}

// ── 6. jail boundary is the CALLER's job: decideOpen only walks ancestors ────
{
  // 'cwd' is /repo/session (a session cwd with no project of its own). /repo is
  // a project. Feeding an already-jailed path from inside cwd, decideOpen WILL
  // climb to /repo when it is within budget — proving the jail must be enforced
  // BEFORE the call, not inside this pure table.
  const fs = mkFs(
    [`/repo/${CFG}`, `/repo/${SLIDES}/cover.html`, '/repo/session/notes.md'],
    ['/repo', `/repo/${SLIDES}`, '/repo/session'],
  )
  const inside = decideOpen('/repo/session/notes.md', undefined, fs.exists, { isDir: fs.isDir })
  check("6 ancestor project within budget IS reachable (jail is the caller's job)", inside.kind === 'workspace' && inside.root === '/repo')
  neg('6 within-budget ancestor must NOT be silently ignored', inside.kind === 'file')

  // And once the ancestor is beyond the budget there is NO hit — the pure table
  // cannot escape the walk cap even though a config exists far above.
  const farDirs = ['/farroot', `/farroot/${SLIDES}`]
  const farFiles = [`/farroot/${CFG}`, `/farroot/${SLIDES}/cover.html`]
  let c = '/farroot'
  for (let i = 0; i < 40; i++) {
    c = `${c}/d${i}`
    farDirs.push(c)
  }
  const leaf = `${c}/f.md`
  farFiles.push(leaf)
  const farFs = mkFs(farFiles, farDirs)
  const out = decideOpen(leaf, undefined, farFs.exists, { isDir: farFs.isDir })
  check('6 over-budget jailbreak path must NOT resolve to the ancestor project', out.kind !== 'workspace')
  neg('6 over-budget jailbreak path must NOT be reported as workspace', out.kind === 'workspace')
}

// ── 7. the decision union carries the shared reject/jail codes (contract) ────
{
  // decideOpen never emits reject/jail, but the union must still expose them so
  // ipc.ts (which CAN emit reject) and L4 (which CAN emit jail) share one type.
  const fs = mkFs([], [])
  const d = decideOpen('/nope/a.md', undefined, fs.exists, { isDir: fs.isDir })
  check("7 unmatched path → 'file'", d.kind === 'file')
  check('7 code constants exist for the other variants', WorkspaceErrorCode.NOT_A_PROJECT === 'E_WORKSPACE_NOT_A_PROJECT')
}

// ── 8. slideRouteUrl: a slide artifact opens its deck route, not the gallery ──
{
  const base = 'http://localhost:5173/'
  check(
    '8 slide file → /s/<id> route',
    slideRouteUrl(base, '/sess/proj/slides/fatiao-desktop-ai/index.tsx') === 'http://localhost:5173/s/fatiao-desktop-ai',
  )
  check(
    '8 slide dir (no trailing file) → /s/<id> route',
    slideRouteUrl(base, '/sess/proj/slides/fatiao-desktop-ai') === 'http://localhost:5173/s/fatiao-desktop-ai',
  )
  check(
    '8 windows separators tolerated',
    slideRouteUrl(base, 'C:\\work\\proj\\slides\\deck-a\\index.tsx') === 'http://localhost:5173/s/deck-a',
  )
  check('8 project root stays the gallery', slideRouteUrl(base, '/sess/proj/open-slide.config.ts') === base)
  check('8 slides/.folders.json is not a deck id', slideRouteUrl(base, '/sess/proj/slides/.folders.json') === base)
  check('8 the slides/ dir itself stays the gallery', slideRouteUrl(base, '/sess/proj/slides') === base)
  check(
    '8 base without a trailing slash still joins',
    slideRouteUrl('http://h:1', '/p/slides/deck-a/x.tsx') === 'http://h:1/s/deck-a',
  )
  check('8 negative: a non-slide path is returned unchanged', slideRouteUrl(base, '/sess/proj/assets/a.png') === base)
  check('8 negative: the gallery url is not returned for a slide', slideRouteUrl(base, '/p/slides/deck-a/i.tsx') !== base)
}

// ── 9. #192: jailAgainstRoots — [sessionCwd?, libraryRoot] multi-root jail ────
{
  const resolvePosix = (from, p) => (p.startsWith('/') ? p : `${from}/${p}`)
  const lib = '/data/library'

  // session path resolves through the session cwd (first candidate that contains it)
  const a = jailAgainstRoots('slides/deck/index.tsx', ['/data/sessions/abc', lib], resolvePosix)
  check("9 session-relative path jails to the session cwd", a.kind === 'ok' && a.abs === '/data/sessions/abc/slides/deck/index.tsx' && a.root === '/data/sessions/abc')
  // library path resolves through the library root when the session cwd does NOT contain it
  const b = jailAgainstRoots('/data/library/slides/deck', ['/data/sessions/abc', lib], resolvePosix)
  check('9 library path jails to the library root', b.kind === 'ok' && b.abs === '/data/library/slides/deck' && b.root === lib)
  // first-candidate-wins: a relative path under BOTH roots picks the session cwd
  // (an absolute path short-circuits through resolve(), so this case uses one).
  const c = jailAgainstRoots('x', ['/both', '/other/nested'], resolvePosix)
  check('9 first containing root wins', c.kind === 'ok' && c.root === '/both' && c.abs === '/both/x')
  // no session at all (null/undefined/'' candidates skipped)
  const d = jailAgainstRoots('slides/deck/index.tsx', [null, undefined, '', lib], resolvePosix)
  check('9 missing session cwd is skipped, library still confines', d.kind === 'ok' && d.root === lib)
  // `..` segments rejected before any resolution
  const e = jailAgainstRoots('../escape/x', [lib], resolvePosix)
  check('9 dot-dot segment is rejected outright', e.kind === 'escape')
  const e2 = jailAgainstRoots('..', [lib], resolvePosix)
  check('9 bare .. is rejected outright', e2.kind === 'escape')
  // a path under neither root is an escape
  const f = jailAgainstRoots('/etc/passwd', ['/data/sessions/abc', lib], resolvePosix)
  check('9 path under neither root escapes', f.kind === 'escape' && f.message.length > 0)
  // no candidates at all → escape (fail-closed)
  const g = jailAgainstRoots('slides/deck/index.tsx', [], resolvePosix)
  check('9 zero candidates fail closed', g.kind === 'escape')
  // negative controls
  neg('9 a session path must NOT be attributed to the library root', a.kind === 'ok' && a.root === lib)
  neg('9 an escape must NOT be reported as ok', f.kind === 'ok')
}

console.log(`\nopenRouting.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`openRouting.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('openRouting.selfcheck: ALL PASSED')
