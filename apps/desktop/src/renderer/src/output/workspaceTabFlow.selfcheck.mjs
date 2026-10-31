#!/usr/bin/env node
/**
 * workspaceTabFlow.selfcheck.mjs — Lane E (qa7-8) renderer gate.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/output/workspaceTabFlow.selfcheck.mjs
 *   FATIAO_WS_TAB_NEGCTL=1 node ...   # must exit 1
 *
 * One project = one tab: after `workspace:open` resolves with a project root,
 * the artifact tab that launched it must go away (`ui/closeArtifact`) and the
 * workspace tab must take its place (`ui/openWorkspaceTab`) — otherwise the
 * same slides project shows two tabs and closing one leaves a stale re-opener.
 *
 * No jsdom here, so this gate is two-pronged (same technique as
 * WorkspacePanel.selfcheck.mjs):
 *   A) SOURCE-level asserts on ArtifactEditorShell.tsx — the twin dispatch
 *      exists, in open-before-close order, guarded against re-issue.
 *   B) PURE-function behaviour — `shouldDedupeArtifactTab` + the tab-order
 *      helpers (`appendTab`/`removeTab`/`neighborAfterRemove`) are sliced
 *      verbatim out of the shipped sources and evaluated here, then driven
 *      through the fixed sequence: open-workspace → close-artifact →
 *      close-workspace → re-open. A regression in the shipped source fails
 *      these asserts even if the guards were edited.
 *
 * Negative control: `FATIAO_WS_TAB_NEGCTL=1` flips one expectation; the real
 * assert then fires and the process exits 1.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SHELL = join(here, 'editors', 'ArtifactEditorShell.tsx')
const CTX = join(here, '..', 'state', 'SessionContext.tsx')
const shell = readFileSync(SHELL, 'utf8')
const ctx = readFileSync(CTX, 'utf8')

const NEG = process.env.FATIAO_WS_TAB_NEGCTL || ''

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

// ── helper: slice a function BODY out of source and rewrap with plain params ─
// Bodies are plain JS (no in-body type annotations); only the headers carry TS,
// so re-wrapping avoids any TS stripping.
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

// eslint-disable-next-line no-new-func
const looksLikeSlidesProjectPath = new Function('sourcePath', bodyOf(shell, 'looksLikeSlidesProjectPath'))
// Rebind: the sliced body calls looksLikeSlidesProjectPath from scope.
const shouldDedupe = (sourcePath, resolvedRoot) =>
  new Function(
    'sourcePath',
    'resolvedRoot',
    'looksLikeSlidesProjectPath',
    bodyOf(shell, 'shouldDedupeArtifactTab'),
  )(sourcePath, resolvedRoot, looksLikeSlidesProjectPath)

// eslint-disable-next-line no-new-func
const appendTab = new Function('order', 'entry', bodyOf(ctx, 'appendTab'))
// eslint-disable-next-line no-new-func
const removeTab = new Function('order', 'kind', 'id', bodyOf(ctx, 'removeTab'))
// eslint-disable-next-line no-new-func
const neighborAfterRemove = new Function('before', 'kind', 'id', bodyOf(ctx, 'neighborAfterRemove'))

// ── A) source-level: the twin dispatch ─────────────────────────────────────
check(
  'shell dispatches ui/openWorkspaceTab after resolve',
  shell.includes("type: 'ui/openWorkspaceTab'"),
)
check(
  'shell dispatches ui/closeArtifact for its own artifact tab',
  /type: 'ui\/closeArtifact', sessionId, artifactId/.test(shell),
)
{
  const iOpen = shell.indexOf("type: 'ui/openWorkspaceTab'")
  const iClose = shell.indexOf("type: 'ui/closeArtifact', sessionId, artifactId")
  check('openWorkspaceTab is dispatched BEFORE closeArtifact (activation untouched)', iOpen > -1 && iClose > iOpen)
}
check(
  'twin dispatch is guarded against re-issue (dedupedRef)',
  shell.includes('dedupedRef.current !== root') && shell.includes('dedupedRef.current = root'),
)
check(
  'guard resets when the artifact path changes',
  shell.includes('dedupedRef.current = null'),
)
// qa7-8 follow-up: the dedupe must not flash-close the overlay it just opened.
// `ui/closeArtifact` clears `activeArtifactId`, which is one of the two things
// AppShell's `isOpened` reads; the shell must call AppShell's reveal hook so the
// workspace tab stays visible (same shape as the browser-reveal path).
check(
  'shell threads the AppShell reveal hook (onEnsureOpen) into ProjectWorkspacePanel',
  /onEnsureOpen\?: \(\) => void/.test(shell) &&
    /<ProjectWorkspacePanel[\s\S]{0,240}?onEnsureOpen=\{onEnsureOpen\}/.test(shell),
)
// F10b: an imported .pptx deck card keeps sourcePath="*.pptx" while the slides entry lives at
// content.path (`sessions/<dir>/slides/<id>/index.tsx`). The shell must probe BOTH fields or the
// deck card renders a useless single-file view and never reaches the workbench.
check(
  'F10b: shell probes sourcePath AND content.path for the slides-project hint',
  /const contentPath =[\s\S]{0,200}\.path/.test(shell) &&
    /\[sourcePath, contentPath\]\.find\(\(p\) => looksLikeSlidesProjectPath\(p\)\)/.test(shell),
)
check(
  'dedupe path calls the reveal hook AFTER closeArtifact',
  (() => {
    const iClose = shell.indexOf("dispatchRef.current({ type: 'ui/closeArtifact', sessionId, artifactId })")
    const iReveal = shell.indexOf('onEnsureOpenRef.current?.()')
    return iClose > -1 && iReveal > iClose
  })(),
)
check(
  'reveal hook is held in a ref (not an effect dep)',
  shell.includes('const onEnsureOpenRef = useRef(onEnsureOpen)') && shell.includes('onEnsureOpenRef.current = onEnsureOpen'),
)
{
  const out = readFileSync(join(here, 'OutputPanel.tsx'), 'utf8')
  check(
    'OutputPanel threads onEnsureOpen into ArtifactEditorShell',
    /onEnsureOpen=\{onEnsureOpen\}/.test(out) && /onEnsureOpen: \(\) => void/.test(out),
  )
}
check(
  'ProjectWorkspacePanel receives the artifact id',
  /function ProjectWorkspacePanel\(\{[\s\S]*?artifactId,/.test(shell),
)
check(
  'EditorBody threads artifactId into ProjectWorkspacePanel',
  /<ProjectWorkspacePanel[\s\S]{0,240}?artifactId=\{artifactId\}/.test(shell),
)
// #192 (lane L3): the owner session is an EXPLICIT prop now — the Library mounts the same
// shell with no session at all, and a Library mount must not borrow the chat's active session
// for the chat-only tab actions. Pinned as "prop exists + is threaded to the panel + is not
// defaulted from `store.activeSessionId`".
check(
  'shell takes an explicit sessionId prop and threads it to ProjectWorkspacePanel',
  /\bsessionId\?: string\b/.test(shell) &&
    /<ProjectWorkspacePanel[\s\S]{0,240}?sessionId=\{sessionId\}/.test(shell),
)
check(
  'the owner session is never silently borrowed from store.activeSessionId',
  !/sessionIdProp\s*\?\?\s*store\.activeSessionId/.test(shell) &&
    !/const sessionId = store\.activeSessionId/.test(shell),
)
check(
  'chat-only tab actions are gated on the session prop (a Library mount dispatches none)',
  /if \(sessionId && shouldDedupeArtifactTab\(sourcePath, root\)/.test(shell) &&
    /if \(sessionId\) \{\s*dispatchRef\.current\(\{\s*type: 'ui\/updateWorkspaceState'/.test(shell),
)
check(
  'shell does not list `dispatch` in an effect dep array',
  !/\}, \[[^\]]*\bdispatch\b[^\]]*\]\)/.test(shell),
)

// ── B) pure behaviour: shouldDedupeArtifactTab ─────────────────────────────
{
  const expected = NEG === '1' ? false : true
  check(
    `slides path + resolved root ⇒ dedupe (${expected})`,
    (shouldDedupe('/proj/slides/intro/index.tsx', '/proj') === true) === expected,
  )
  check('no resolved root ⇒ no dedupe', shouldDedupe('/proj/slides/intro/index.tsx', null) === false)
  check('non-slides path + root ⇒ no dedupe', shouldDedupe('/proj/docs/notes.md', '/proj') === false)
  check('undefined path ⇒ no dedupe', shouldDedupe(undefined, '/proj') === false)
}

// ── B2) the fixed sequence: open-workspace → close-artifact → close → re-open ─
{
  // Start: one artifact tab open (the chat card click selected it).
  let order = [{ kind: 'artifact', id: 'art-1' }]
  const workspaces = {}

  // 1. ui/openWorkspaceTab: workspace tab appended (order + mirror).
  order = appendTab(order, { kind: 'workspace', id: '/proj' })
  workspaces['/proj'] = { status: 'starting' }
  check('after open: both entries present before close', order.length === 2)

  // 2. ui/closeArtifact self: artifact entry removed, workspace stays.
  order = removeTab(order, 'artifact', 'art-1')
  check(
    'after closeArtifact: one project = one tab',
    order.length === 1 && order[0].kind === 'workspace' && order[0].id === '/proj',
  )
  check(
    'after closeArtifact: no residual artifact label',
    !order.some((e) => e.kind === 'artifact' && e.id === 'art-1'),
  )

  // 3. ui/closeWorkspaceTab: mirror cleared + order entry removed.
  const neighbor = neighborAfterRemove(
    [{ kind: 'workspace', id: '/proj' }],
    'workspace',
    '/proj',
  )
  order = removeTab(order, 'workspace', '/proj')
  delete workspaces['/proj']
  check('after closeWorkspaceTab: order empty', order.length === 0)
  check('after closeWorkspaceTab: workspaces[root] cleared', workspaces['/proj'] === undefined)
  check('after closeWorkspaceTab: no neighbor to fall back to', neighbor === null)

  // 4. Chat card clicked again: artifact tab re-opens (re-runnable).
  order = appendTab(order, { kind: 'artifact', id: 'art-1' })
  check(
    're-open after close: artifact tab rebuilds',
    order.length === 1 && order[0].kind === 'artifact',
  )
  // And the dedupe gate still fires for the second resolve.
  check(
    're-open after close: dedupe gate still fires',
    shouldDedupe('/proj/slides/intro/index.tsx', '/proj') === true,
  )
}

// ── B3) closeArtifact when NOT active leaves activation alone ───────────────
// (The twin dispatch closes self only after openWorkspaceTab already activated
// the workspace tab, so `wasActive` is false. Prove the order helper keeps a
// non-active close side-effect-free on its neighbours.)
{
  const before = [
    { kind: 'artifact', id: 'art-1' },
    { kind: 'workspace', id: '/proj' },
  ]
  const order = removeTab(before, 'artifact', 'art-1')
  check(
    'closing a non-active artifact keeps the workspace entry',
    order.length === 1 && order[0].kind === 'workspace',
  )
}

console.log(`\nworkspaceTabFlow.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`workspaceTabFlow.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('workspaceTabFlow.selfcheck: ALL PASSED')
