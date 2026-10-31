#!/usr/bin/env node
/**
 * ArtifactEditorShell.retry.selfcheck.mjs — Lane F / D3 gate: a FIRST `workspace:open` failure
 * must not be a dead end.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/output/editors/ArtifactEditorShell.retry.selfcheck.mjs
 *   FATIAO_FIRSTOPEN_MUT=no-retry|wrong-path|no-state node ...   # must exit 1
 *
 * Why: with no resolved root, `ProjectWorkspacePanel` renders the raw `openError` and never mounts
 * `WorkspacePanel` — so the crash surface that owns reason + restarts + retry never runs. On the
 * real machine (Windows 11 x64 packaged, `.pptx` dropped → card click) a `dev` script exiting 1 on
 * the FIRST start left the user with "Failed to start / dev server exited during start" and no
 * control at all.
 *
 * Prongs (no jsdom, same technique as workspaceTabFlow.selfcheck.mjs):
 *   A) SOURCE: the openError branch renders a Retry button wired to `disabled={retrying}`.
 *   B) BEHAVIOUR: `isWorkspaceStartFailure` (sliced verbatim out of the shipped .tsx) gates the
 *      control: start/spawn/toolchain codes and unlabelled failures retryable, non-start codes not.
 *   C) BEHAVIOUR: the sliced `openWorkspace` body re-issues `workspace.open` with the SAME
 *      `sessionId` + `sourcePath` on every invocation (mount + retry share one call site), and the
 *      retry flag is cleared when the attempt settles.
 *   D) SOURCE: the toolchain-missing branch still renders its guidance and NOT a bare retry.
 *   E) BEHAVIOUR: the failure branch asks `workspace.getState` for the live `restarts` count; a
 *      value > 0 reaches the crash surface through `restartCountLabel`, and an absent / non-numeric
 *      count renders NOTHING (no "0", no NaN).
 *
 * `FATIAO_FIRSTOPEN_MUT` mutates an in-memory copy (repo never touched) and the named check must
 * go red — that is the negative control.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SHELL = join(here, 'ArtifactEditorShell.tsx')
const PANEL = join(here, '..', 'WorkspacePanel.tsx')
const I18N = join(here, '..', '..', 'i18n', 'i18n.ts')
const MUT = process.env.FATIAO_FIRSTOPEN_MUT || ''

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

const shipped = readFileSync(SHELL, 'utf8')

function mutate(src, kind) {
  switch (kind) {
    case 'no-retry':
      return src.replace(/\{isWorkspaceStartFailure\(openCode, openError\) \? \([\s\S]*?\) : null\}/, '{null}')
    case 'wrong-path':
      return src.replace('path: sourcePath', 'path: artifactId')
    case 'no-state':
      // Drop the failure-branch snapshot: the restart count becomes unreachable again.
      // #192 (lane L3): the call carries the optional-hint helper instead of a bare
      // `{ sessionId }`, because a Library-opened project has no session row (main, lane L2,
      // resolves the root from the path alone). Same mutation, same meaning: the snapshot is gone.
      return src.replace(
        'await window.api.workspace.getState({ ...wsSession(sessionId) })',
        'await Promise.resolve({ ok: false })',
      )
    default:
      throw new Error(`unknown FATIAO_FIRSTOPEN_MUT=${kind} (expected no-retry | wrong-path | no-state)`)
  }
}
const source = MUT ? mutate(shipped, MUT) : shipped
if (MUT) {
  assert.notEqual(source, shipped, `FATIAO_FIRSTOPEN_MUT=${MUT} did not change the shipped source — mutation stale`)
}

function bodyOf(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `${name} must exist`)
  const open = src.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  assert.ok(end > open, `${name} body must be balanced`)
  return src.slice(open + 1, end - 1)
}

/** The openError ? ( … ) branch body, as JSX text. */
function extractOpenErrorBranch(src) {
  const at = src.indexOf(') : openError ? (')
  assert.ok(at > 0, 'ProjectWorkspacePanel must keep its `) : openError ? (` branch')
  const open = src.indexOf('<>', at)
  const end = src.indexOf('</>', open)
  assert.ok(open > at && end > open, 'the openError branch must be a balanced JSX fragment')
  return src.slice(open + 2, end)
}

/** The `openWorkspace` (`useCallback`) body, minus its outer braces. */
function openBodyOf(src) {
  const start = src.indexOf('const openWorkspace = useCallback(async () => {')
  assert.ok(start >= 0, 'ProjectWorkspacePanel must keep `const openWorkspace = useCallback(async () => {`')
  const open = src.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  assert.ok(end > open, 'openWorkspace body must be balanced')
  return src.slice(open + 1, end - 1)
}

/**
 * Rebuild the shipped `wsSession` (the optional-session-hint helper) as plain JS.
 * Its body is plain JS apart from the one TS cast that papers over `env.d.ts`/`preload`
 * still typing `sessionId` as required — that cast is stripped here, and stripping it is
 * itself asserted, so a rewritten helper fails loudly instead of silently diverging.
 */
function makeWsSession(src) {
  const body = bodyOf(src, 'wsSession')
  assert.ok(body.includes('sessionId ? { sessionId } : {}'), 'wsSession must keep its omit-the-key shape')
  const js = body.replace(/\s+as SessionHint/, '')
  assert.ok(js !== body, 'wsSession cast shim stale — the TS-only cast moved')
  // eslint-disable-next-line no-new-func
  return new Function('sessionId', js)
}

/** Rebuild the shipped `openWorkspace` as a callable with injected deps. */
function makeRunner(src, deps) {
  const body = openBodyOf(src)
    // The only TS-only syntax in the body: `res.value.root as string`.
    .replace(/\s+as string/g, '')
  // eslint-disable-next-line no-new-func
  const run = new Function(
    'window',
    'sessionId',
    'sourcePath',
    'artifactId',
    'setResolvedRoot',
    'setOpenError',
    'setOpenCode',
    'setFailedRestarts',
    'setRetrying',
    'dispatchRef',
    'dedupedRef',
    'runSeq',
    'shouldDedupeArtifactTab',
    'wsSession',
    'onEnsureOpenRef',
    't',
    'localeRef',
    `return (async () => {${body}\n})()`,
  )
  return () =>
    run(
      { api: { workspace: { open: deps.open, getState: deps.getState } } },
      'sess-1',
      '/sessions/s1/slides/deck-round2/index.tsx',
      'art-1',
      () => {},
      deps.onFailure || (() => {}),
      () => {},
      deps.onRestarts || (() => {}),
      (v) => deps.retryingLog?.push(v),
      { current: () => {} },
      { current: null },
      { current: 0 },
      () => true,
      makeWsSession(src),
      { current: undefined },
      (_locale, key) => key,
      { current: 'zh' },
    )
}

/** Rebuild `crashCopy` + `restartCountLabel` from WorkspacePanel so the surface is testable. */
function makeRestartLabel() {
  const panel = readFileSync(PANEL, 'utf8')
  const crashCopyBody = bodyOf(panel, 'crashCopy')
  const restartBody = bodyOf(panel, 'restartCountLabel')
  // eslint-disable-next-line no-new-func
  return new Function(
    'locale',
    'restarts',
    'translate',
    `const crashCopy = (locale, key, translate, vars) => {${crashCopyBody}}
     return (function (locale, restarts, translate) {${restartBody}})(locale, restarts, translate)`,
  )
}

// ── A) source: the branch renders a wired retry control ────────────────
{
  const branch = extractOpenErrorBranch(source)
  check('openError branch renders the retry label', branch.includes("t(locale, 'output.workspace.retry')"))
  check('retry control is a Button', /<Button[\s\S]*?<\/Button>/.test(branch))
  check('retry button is disabled while the retry is in flight', branch.includes('disabled={retrying}'))
  check('retry button re-runs openWorkspace', branch.includes('onClick={() => void openWorkspace()}'))
  check('retry label resolved in i18n (zh + en + pack tables exist)', readFileSync(I18N, 'utf8').split("'output.workspace.retry'").length - 1 >= 2)
}

// ── B) pure gate ────────────────────────────────────────────────────────────
{
  // eslint-disable-next-line no-new-func
  const isStartFailure = new Function('openCode', 'openError', bodyOf(source, 'isWorkspaceStartFailure'))
  check('spawn failure is retryable', isStartFailure('E_WORKSPACE_SPAWN_FAILED', 'dev server exited during start') === true)
  check('restart-exhausted is retryable', isStartFailure('E_WORKSPACE_RESTART_EXHAUSTED', 'crashed') === true)
  check('toolchain-missing is retryable (guidance branch wins first)', isStartFailure('E_WORKSPACE_TOOLCHAIN_MISSING', 'node missing') === true)
  check('unlabelled failure is retryable', isStartFailure(undefined, 'dev server exited during start') === true)
  check('no failure ⇒ no retry', isStartFailure(undefined, null) === false)
  check('non-start failure ⇒ no retry', isStartFailure('E_NOT_A_PROJECT', 'not a slides project') === false)
}

// ── C) the sliced openWorkspace body re-issues the SAME request ────────────
{
  const calls = []
  const retryingLog = []
  const failures = []
  const invoke = makeRunner(source, {
    open: async (args) => {
      calls.push(args)
      return { ok: false, message: 'dev server exited during start', fatiaoCode: 'E_WORKSPACE_SPAWN_FAILED' }
    },
    getState: async () => ({ ok: false }),
    onFailure: (msg) => failures.push(msg),
    retryingLog,
  })

  await invoke()
  check('first attempt issues workspace.open once', calls.length === 1)
  check(
    'first attempt uses the same sessionId + sourcePath',
    calls[0]?.sessionId === 'sess-1' && calls[0]?.path === '/sessions/s1/slides/deck-round2/index.tsx' && calls[0]?.focus === true,
  )
  check(
    'failure is surfaced from the Result (error reset, then the message)',
    failures[0] === null && failures[1] === 'dev server exited during start',
  )
  check('retry flag turns on then settles off', retryingLog[0] === true && retryingLog[retryingLog.length - 1] === false)

  await invoke()
  check('retry re-issues workspace.open (second call)', calls.length === 2)
  check(
    'retry repeats the same sessionId + sourcePath',
    calls[1]?.sessionId === calls[0].sessionId && calls[1]?.path === calls[0].path && calls[1]?.focus === true,
  )
  check(
    'mount effect and button share the one open call site',
    source.split('window.api.workspace.open(').length - 1 === 1 &&
      /useEffect\(\(\) => \{[\s\S]*?void openWorkspace\(\)/.test(source) &&
      source.includes('onClick={() => void openWorkspace()}'),
  )
}

// ── E) the failure branch asks getState and the count reaches the surface ──
{
  const openBody = openBodyOf(source)
  check('failure branch calls workspace.getState', openBody.includes('window.api.workspace.getState('))
  check(
    'getState is asked exactly once (no per-render polling from the retry path)',
    openBody.split('window.api.workspace.getState(').length - 1 === 1,
  )

  const labelFor = makeRestartLabel()
  const translate = (_locale, key, vars) => `${key}=${vars?.n}`

  for (const [snapshot, expected] of [
    [{ ok: true, value: { root: '/proj', restarts: 3 } }, 3],
    [{ ok: true, value: { root: '/proj', restarts: 1 } }, 1],
  ]) {
    const seen = []
    const invoke = makeRunner(source, {
      open: async () => ({ ok: false, message: 'crashed', fatiaoCode: 'E_WORKSPACE_RESTART_EXHAUSTED' }),
      getState: async () => snapshot,
      onRestarts: (n) => seen.push(n),
    })
    await invoke()
    const numeric = seen.filter((n) => typeof n === 'number')
    check(`getState restarts=${expected} reaches failedRestarts`, seen[0] === undefined && numeric.length === 1 && numeric[0] === expected)
    const label = labelFor('zh', numeric[0], translate)
    check(`restarts=${expected} renders through restartCountLabel`, typeof label === 'string' && label.endsWith(`=${expected}`))
  }

  const unknownSeen = []
  const invokeUnknown = makeRunner(source, {
    open: async () => ({ ok: false, message: 'crashed', fatiaoCode: 'E_WORKSPACE_SPAWN_FAILED' }),
    getState: async () => ({ ok: true, value: { root: '/proj' } }),
    onRestarts: (n) => unknownSeen.push(n),
  })
  await invokeUnknown()
  check('absent restarts stores no number', unknownSeen.filter((n) => typeof n === 'number').length === 0)
  const none = labelFor('zh', unknownSeen.filter((n) => typeof n === 'number')[0], translate)
  check('absent restarts renders nothing (no "0", no NaN)', none === undefined && !String(none).includes('0') && !String(none).includes('NaN'))
  check('non-numeric restarts renders nothing', labelFor('zh', NaN, translate) === undefined && labelFor('zh', '3', translate) === undefined)
  check('zero is not fabricated into the surface', labelFor('zh', undefined, translate) === undefined)

  check(
    'surface falls back from the mirror to failedRestarts',
    source.includes('mirrorRestarts ?? failedRestarts') && source.includes('restartCountLabel(locale, mirrorRestarts ?? failedRestarts, t)'),
  )
  check('no `?? 0` / `|| 0` fallback invented for restarts', !/restarts[^\n]*?(?:\?\?|\|\|)\s*0/.test(source))
  check('failedRestarts is reset at the start of every attempt', /setFailedRestarts\(undefined\)/.test(openBodyForReset(source)))
}

function openBodyForReset(src) {
  return openBodyOf(src).split('await window.api.workspace.open(')[0]
}

// ── D) toolchain guidance branch unchanged + no bare retry ─────────────────
{
  const iToolchain = source.indexOf('{toolchainMissing ? (')
  const iOpenError = source.indexOf(') : openError ? (')
  check('toolchain branch is checked BEFORE the openError branch', iToolchain > 0 && iOpenError > iToolchain)
  const branch = source.slice(iToolchain, iOpenError)
  check('toolchain branch keeps its guidance copy', branch.includes("'output.workspace.missingToolchain'") && branch.includes("'output.workspace.missingToolchainBody'"))
  check('toolchain branch does NOT render a bare retry', !branch.includes("'output.workspace.retry'") && !branch.includes('openWorkspace()'))
  check('Starting… branch unchanged', source.includes("t(locale, 'output.workspace.statusStarting')"))
}

console.log(`\nArtifactEditorShell.retry.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`ArtifactEditorShell.retry.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('ArtifactEditorShell.retry.selfcheck: ALL PASSED')
