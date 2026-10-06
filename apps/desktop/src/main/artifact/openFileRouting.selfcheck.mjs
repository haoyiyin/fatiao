/**
 * Run: node apps/desktop/src/main/artifact/openFileRouting.selfcheck.mjs
 * (plain node; imports the frozen sibling protocol.ts via Node typeless ESM)
 *
 * Lane L4 — project-entry routing for `artifact:openFile`.
 *
 * Covers (spec §验收):
 *  1. `protocol.findProjectRoot` — file-inside-project hits, directory-is-root hits, and the
 *     jailed `exists` (paths outside the session cwd are invisible) misses.
 *  2. SOURCE assertion: the workspace branch never calls `shell.openPath` (a directory would pop
 *     Explorer) and the `file` branch routes to the workspace BEFORE the legacy open.
 *  3. SOURCE assertion: the `{ opened: 'workspace', tabId }` response shape is present.
 *
 * Plus negative controls: two deliberately-broken mutants of the real source are fed through the
 * SAME checks and MUST be rejected (so the checks cannot pass vacuously).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findProjectRoot, PROJECT_ANCHOR_MAX_DEPTH } from '../workspace/protocol.ts'

const here = dirname(fileURLToPath(import.meta.url))

let failed = 0
function check(label, cond) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. findProjectRoot — pure, injected `exists` (frozen contract from protocol.ts)
// ─────────────────────────────────────────────────────────────────────────────
{
  // A fake project: /sess/proj/{open-slide.config.ts, slides/}.  The jail is modelled the way
  // production does it — the caller jails `abs` BEFORE the walk, and the injected `exists` only
  // ever sees paths inside the session cwd.
  const CWD = '/sess/cwd'
  const PROJ = '/sess/cwd/proj'
  const present = new Set([
    `${PROJ}/open-slide.config.ts`,
    `${PROJ}/slides`,
    `${PROJ}/slides/deck1/index.tsx`,
  ])
  const existsInCwd = (p) => (p === CWD || p.startsWith(CWD + '/')) && present.has(p)
  const isDir = (p) => p === CWD || p === PROJ || p === `${PROJ}/slides` || p === `${PROJ}/slides/deck1`

  // (a) a FILE inside the project walks up to the project root
  check(
    "file inside project hits the root",
    findProjectRoot(`${PROJ}/slides/deck1/index.tsx`, existsInCwd, { isDir, maxDepth: PROJECT_ANCHOR_MAX_DEPTH }) === PROJ,
  )
  // (b) the DIRECTORY that IS the project root hits
  check(
    "directory that is the project root hits",
    findProjectRoot(PROJ, existsInCwd, { isDir, maxDepth: PROJECT_ANCHOR_MAX_DEPTH }) === PROJ,
  )
  // (c) a directory INSIDE the project (e.g. slides/) also hits the ancestor root
  check(
    "directory inside project hits the ancestor root",
    findProjectRoot(`${PROJ}/slides`, existsInCwd, { isDir, maxDepth: PROJECT_ANCHOR_MAX_DEPTH }) === PROJ,
  )
  // (d) jail: a project living OUTSIDE the session cwd is not reachable because the injected
  //     `exists` refuses out-of-cwd paths (the production jail). must NOT hit.
  const outsideExists = (p) =>
    (p === CWD || p.startsWith(CWD + '/')) && present.has(p) // everything else invisible
  check(
    "jailed exists never escapes the session cwd",
    findProjectRoot(CWD, outsideExists, { isDir: (p) => p === CWD, maxDepth: PROJECT_ANCHOR_MAX_DEPTH }) === null,
  )
  // (e) a path with neither config nor slides/ never hits
  check(
    "no config+slides anywhere -> no hit",
    findProjectRoot('/sess/cwd/plain/notes.md', existsInCwd, { isDir: () => false, maxDepth: PROJECT_ANCHOR_MAX_DEPTH }) === null,
  )
  // (f) only ONE of the two criteria is not enough (config without slides/)
  const onlyConfig = (p) => p === `${PROJ}/open-slide.config.ts`
  check(
    "config without slides/ -> no hit",
    findProjectRoot(PROJ, onlyConfig, { isDir: () => true, maxDepth: PROJECT_ANCHOR_MAX_DEPTH }) === null,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 2/3. SOURCE assertions on the real ipc.ts + negative controls (mutants)
// ─────────────────────────────────────────────────────────────────────────────
const src = readFileSync(join(here, 'ipc.ts'), 'utf8')

function sliceBetween(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker)
  if (a < 0) return ''
  const b = text.indexOf(endMarker, a + startMarker.length)
  return b < 0 ? text.slice(a) : text.slice(a, b)
}

/** All source-level checks as pure predicates over the source text (so mutants can be fed in). */
function sourceChecks(s) {
  const branchSrc = sliceBetween(s, 'async function tryOpenWorkspaceBranch(', "'artifact:openFile',")
  const handlerSrc = sliceBetween(s, "'artifact:openFile',", "'artifact:saveFile',")
  return [
    ['workspace branch extracts to a non-empty body', branchSrc.length > 200],
    ['workspace branch uses protocol.findProjectRoot(abs, ...)', branchSrc.includes('findProjectRoot(abs')],
    ['workspace branch is fail-soft: dynamic import of ../workspace/ipc', branchSrc.includes("await import('../workspace/ipc')")],
    ['no top-level STATIC import of ../workspace/ipc (fail-soft)', !/^\s*import\s[^\n]*from\s+'\.\.\/workspace\/ipc'/m.test(s)],
    ['workspace branch never calls shell.openPath (dir would open Explorer)', !branchSrc.includes('shell.openPath')],
    ['file branch jails without isFile() (jailedFileArtifactPath)', handlerSrc.includes('jailedFileArtifactPath(doc)')],
    ['file branch does NOT use resolveFileArtifactAbs (which rejects dirs)', !handlerSrc.includes('resolveFileArtifactAbs(')],
    ['file branch routes to the workspace branch', handlerSrc.includes('await tryOpenWorkspaceBranch(doc.sessionId, abs)')],
    [
      'workspace routing happens BEFORE the legacy shell.openPath(abs)',
      handlerSrc.indexOf('tryOpenWorkspaceBranch(') > -1 &&
        handlerSrc.indexOf('tryOpenWorkspaceBranch(') < handlerSrc.indexOf('shell.openPath(abs)'),
    ],
    [
      'non-project file path still guards isFile() before shell.openPath',
      /if \(!existsSync\(abs\) \|\| !statSync\(abs\)\.isFile\(\)\) throw new Error\('File not found'\)/.test(handlerSrc),
    ],
    ['legacy shell.openPath(abs) is preserved for non-project paths', handlerSrc.includes('await shell.openPath(abs)')],
    [
      "{ opened: 'workspace', tabId } response shape present",
      /\{\s*opened:\s*'workspace'[\s\S]{0,40}tabId/.test(s),
    ],
    ["legacy { opened: true } response preserved", /success\(\{ opened: true \}\)/.test(s)],
  ]
}

console.log('\n-- L4 source assertions (real ipc.ts) --')
for (const [label, cond] of sourceChecks(src)) check(label, cond)

// Negative controls: mutate the criterion to a permanent hit / permanent miss and require that at
// least one of the very same checks turns red (proves the checks gate the behaviour, not nothing).
console.log('\n-- L4 negative controls (mutants must be rejected) --')
{
  // mutant A — criterion 永真: replace the frozen findProjectRoot probe with a constant hit.
  const mutA = src.replace('findProjectRoot(abs', 'alwaysTrue(abs')
  check('mutant A actually mutated the source', mutA !== src)
  const aResults = sourceChecks(mutA)
  const aFailed = aResults.filter(([, ok]) => !ok)
  check('mutant A (always-hit criterion) is rejected by the checks', aFailed.length >= 1)
  for (const [label] of aFailed) console.error('  (mutant A red:', label + ')')

  // mutant B — criterion 永假: the handler stops consulting the workspace branch at all.
  const mutB = src.replace('await tryOpenWorkspaceBranch(doc.sessionId, abs)', 'await Promise.resolve(null)')
  check('mutant B actually mutated the source', mutB !== src)
  const bResults = sourceChecks(mutB)
  const bFailed = bResults.filter(([, ok]) => !ok)
  check('mutant B (never-routes-to-workspace) is rejected by the checks', bFailed.length >= 1)
  for (const [label] of bFailed) console.error('  (mutant B red:', label + ')')
}

console.log('')
if (failed > 0) {
  console.error(`openFileRouting.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('openFileRouting.selfcheck: all passed')
