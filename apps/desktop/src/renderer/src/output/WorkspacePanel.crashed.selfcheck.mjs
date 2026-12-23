#!/usr/bin/env node
/**
 * WorkspacePanel.crashed.selfcheck.mjs — D3 gate ("the failure surface hides the reason and
 * offers no way out").
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/output/WorkspacePanel.crashed.selfcheck.mjs
 *
 * Why this exists: a `crashed` workspace rendered ONLY `{mirror?.url}` — an empty div — while
 * main had carefully composed a reason (`dev server failed (WorkspaceReadyTimeout: ready-timeout):
 * ! Built-in skills are out of date…`). The retry control existed only in the `unavailable`
 * branch, so a crash was a dead end, and `restarts` was never shown.
 *
 * Three prongs:
 *   A) RENDER: the `status === 'crashed'` JSX branch is sliced out of the SHIPPED `.tsx` and
 *      rendered through the real helpers + real i18n + real antd with react-dom/server, so a
 *      regression in the shipped render path fails here even if the text guards were edited.
 *   B) PURE helpers exported by the real `.tsx`: crashReason / restartCountLabel /
 *      showsCrashRetry.
 *   C) MIRROR + i18n: `ui/updateWorkspaceState`'s reducer carries `lastError` + `restarts`, and
 *      zh / en / every shipped pack resolve the two new keys with `{n}` intact; a missing key
 *      falls back to real copy, never to '' .
 *
 * Mutation legs — each must exit 1 with the named check red (the repo is never touched; the
 * mutation is applied to an in-memory copy of the source):
 *   FATIAO_D3_MUT=drop-message   → 'crashed + message: the reason is rendered verbatim'
 *   FATIAO_D3_MUT=no-retry       → 'crashed without message: retry control still rendered'
 *   FATIAO_D3_MUT=drop-restarts  → 'crashed + message: restart count is shown'
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
// output → src → renderer → src → desktop → apps → <repo root>
const repoRoot = join(here, '..', '..', '..', '..', '..', '..')
const TSX = join(here, 'WorkspacePanel.tsx')
const MIRROR_TS = join(here, '..', 'state', 'workspaceMirror.ts')

const MUT = process.env.FATIAO_D3_MUT || ''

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

// Imported FIRST, before the render prongs: tsx's loader treats later dynamic imports of a
// module that is already in the graph inconsistently (observed: namespace reduced to `default`).
const mirrorMod = await import('../state/workspaceMirror.ts')

const shipped = readFileSync(TSX, 'utf8')

function mutate(src, kind) {
  switch (kind) {
    case 'drop-message':
      // The exact render path that prints the reason.
      return src.replace('<pre style={crashReasonStyle}>{reason}</pre>', '<pre style={crashReasonStyle} />')
    case 'no-retry':
      return src.replace(
        'showsCrashRetry(status) && (\n                  <Space>\n                    <Button size="small" type="primary" onClick={() => void onRestart()}>\n                      {t(locale, \'output.workspace.retry\')}\n                    </Button>\n                  </Space>\n                )',
        'false',
      )
    case 'drop-restarts':
      return src.replace(
        '{restartsLabel ? <div style={{ opacity: 0.7 }}>{restartsLabel}</div> : null}',
        '',
      )
    default:
      throw new Error(`unknown FATIAO_D3_MUT=${kind} (expected drop-message | no-retry | drop-restarts)`)
  }
}
const panelSource = MUT ? mutate(shipped, MUT) : shipped
if (MUT) {
  assert.notEqual(panelSource, shipped, `FATIAO_D3_MUT=${MUT} did not change the render path — the mutation is stale`)
}

// ── slice the crashed branch out of the shipped (or mutated) .tsx ───────────
function extractCrashedBranch(src) {
  const marker = ": status === 'crashed' ? ("
  const at = src.indexOf(marker)
  assert.ok(at > 0, "WorkspacePanel.tsx must keep the `status === 'crashed' ? (` branch")
  const open = src.indexOf('<>', at)
  const end = src.indexOf('</>', open)
  assert.ok(open > at && end > open, 'the crashed branch must be a balanced JSX fragment')
  return src.slice(open + 2, end)
}
const crashedBranch = extractCrashedBranch(panelSource)

// ── render that branch with the REAL helpers / i18n / components ────────────
// The branch is compiled as a throwaway component INSIDE a tmp dir that symlinks the repo's
// node_modules, so the real antd `Button`/`Space`, the real `t()` and the real helper exports
// render through react-dom/server — i.e. the shipped render path, not a re-implementation.
const selfNoExt = join(here, 'WorkspacePanel').replace(/\\/g, '/')
const i18nNoExt = join(here, '..', 'i18n', 'i18n').replace(/\\/g, '/')

/** Slice the real `crashReasonStyle` object literal out of the shipped source. */
function extractCrashReasonStyle(src) {
  const at = src.indexOf('const crashReasonStyle: CSSProperties = {')
  assert.ok(at > 0, 'WorkspacePanel.tsx must keep the crashReasonStyle object')
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  assert.fail('crashReasonStyle must be balanced')
}
const crashReasonStyleLiteral = extractCrashReasonStyle(panelSource)

const tempDirs = []
async function renderBranch(branchSrc, mirror, locale = 'zh') {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-d3-'))
  tempDirs.push(dir)
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir')
  const target = join(dir, 'Branch.tsx')
  writeFileSync(
    target,
    `import React from 'react'
import { Button, Space } from 'antd'
import { t } from '${i18nNoExt}'
import { crashCopy, crashReason, restartCountLabel, showsCrashRetry } from '${selfNoExt}'
const crashReasonStyle = ${crashReasonStyleLiteral}
export default function Branch(props: { mirror: any; locale: string; onRestart: () => void }): JSX.Element {
  const { mirror, locale, onRestart } = props
  const status = mirror?.status ?? 'starting'
  const reason = crashReason(mirror?.lastError)
  const restartsLabel = restartCountLabel(locale, mirror?.restarts, t)
  return (<>
${branchSrc}
</>)
}
`,
    'utf8',
  )
  const mod = await import(pathToFileURL(target).href)
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  return renderToStaticMarkup(createElement(mod.default, { mirror, locale, onRestart: () => {} }))
}

// ── A) render the crashed surface ──────────────────────────────────────────
const LONG_TAIL =
  'dev server failed (WorkspaceReadyTimeout: ready-timeout): ! Built-in skills are out of date: apply-comments, create-slide\n    Run `open-slide sync:skills` to update.'

{
  const html = await renderBranch(crashedBranch, {
    status: 'crashed',
    lastError: { message: LONG_TAIL, fatiaoCode: 'E_WORKSPACE_SPAWN_FAILED' },
    restarts: 4,
  })
  check('crashed + message: the reason is rendered verbatim', html.includes(LONG_TAIL))
  check('crashed + message: the reason keeps its line breaks (pre-wrap)', /white-space:pre-wrap/.test(html))
  check('crashed + message: the reason is selectable (user-select:text)', /user-select:text/.test(html))
  check('crashed + message: the reason is monospace', /monospace/.test(html))
  check('crashed + message: the reason is height-capped + scrollable', /max-height:240px/.test(html) && /overflow:auto/.test(html))
  check('crashed + message: heading is output.workspace.statusCrashed (启动失败)', html.includes('启动失败'))
  check('crashed + message: details label is output.workspace.details (失败原因)', html.includes('失败原因'))
  check('crashed + message: restart count is shown (已自动重启 4 次)', /已自动重启\s*4\s*次/.test(html))
  check('crashed + message: a retry control is rendered', /重\s*试/.test(html) && /<button/.test(html))
}

{
  const html = await renderBranch(crashedBranch, { status: 'crashed', restarts: 0 })
  check('crashed without message: heading still rendered', html.includes('启动失败'))
  check('crashed without message: retry control still rendered', /重\s*试/.test(html) && /<button/.test(html))
  check('crashed without message: restart count 0 is still shown', /已自动重启\s*0\s*次/.test(html))
  check('crashed without message: no details block (nothing to show)', !html.includes('失败原因'))
}

{
  const withUrl = await renderBranch(crashedBranch, { status: 'crashed', url: 'http://localhost:5174/', restarts: 1 })
  check('crashed: the URL is shown when present', withUrl.includes('http://localhost:5174/'))
  const noUrl = await renderBranch(crashedBranch, { status: 'crashed' })
  check('crashed: with no URL no empty address div is injected', !noUrl.includes('localhost:'))
  check('crashed: with no restarts count no counter line is invented', !/已自动重启/.test(noUrl))
}

// ── A2) source guards on the shipped render path ───────────────────────────
check('shipped source renders the reason via <pre style={crashReasonStyle}>{reason}</pre>', shipped.includes('<pre style={crashReasonStyle}>{reason}</pre>'))
check(
  'the URL is guarded (no unconditional/empty address div)',
  /\{mirror\?\.url \? <div style=\{\{ opacity: 0\.7 \}\}>\{mirror\?\.url \?\? ''\}<\/div> : null\}/.test(shipped),
)
check(
  'crashed retry is the SAME onRestart the unavailable branch uses',
  /showsCrashRetry\(status\)[\s\S]{0,400}onClick=\{\(\) => void onRestart\(\)\}/.test(shipped),
)
check(
  'the workspace:state subscription forwards lastError + restarts',
  shipped.includes('next.lastError !== undefined ? { lastError: next.lastError }') &&
    shipped.includes('next.restarts !== undefined ? { restarts: next.restarts }'),
)
check(
  'the details label goes through crashCopy (zh fallback, never empty)',
  shipped.includes("crashCopy(locale, 'output.workspace.details', t)"),
)
check(
  'the getState hydrate forwards lastError + restarts',
  shipped.includes('res.value.lastError !== undefined ? { lastError: res.value.lastError }') &&
    shipped.includes('res.value.restarts !== undefined ? { restarts: res.value.restarts }'),
)

// ── B) pure helpers exported by the real .tsx ──────────────────────────────
const panel = await import(pathToFileURL(TSX).href)
const { showsCrashRetry, crashReason, restartCountLabel, crashCopy } = panel
check('showsCrashRetry(crashed) === true', showsCrashRetry('crashed') === true)
check('showsCrashRetry(starting) === false', showsCrashRetry('starting') === false)
check('showsCrashRetry(ready) === false', showsCrashRetry('ready') === false)
check('showsCrashRetry(unavailable) === false (that branch owns its own button)', showsCrashRetry('unavailable') === false)
check('crashReason returns the message verbatim', crashReason({ message: 'boom: tail' }) === 'boom: tail')
check('crashReason(undefined) === undefined', crashReason(undefined) === undefined)
check("crashReason({ message: '' }) === undefined (no empty block)", crashReason({ message: '' }) === undefined)
{
  const fakeT = (_l, _k, vars) => `n=${vars.n}`
  check('restartCountLabel(3) goes through output.workspace.restarts', restartCountLabel('zh', 3, fakeT) === 'n=3')
  check('restartCountLabel(0) renders (0 is information)', restartCountLabel('zh', 0, fakeT) === 'n=0')
  check('restartCountLabel(undefined) === undefined', restartCountLabel('zh', undefined, fakeT) === undefined)
  // A pack that blanks the key (or is missing it) must fall back to the built-in zh copy.
  const blankT = (loc, key, vars) => (loc === 'zh' ? `zh:${key}:${vars?.n ?? ''}` : '')
  check('crashCopy falls back to zh when a pack blanks the key', crashCopy('ja', 'output.workspace.details', blankT) === 'zh:output.workspace.details:')
  check('crashCopy falls back to zh when a pack omits the key', crashCopy('ja', 'output.workspace.restarts', blankT, { n: 2 }) === 'zh:output.workspace.restarts:2')
  check('crashCopy keeps a real translation', crashCopy('zh', 'output.workspace.details', blankT) === 'zh:output.workspace.details:')
  check('crashCopy never returns the raw key when a translation exists', crashCopy('ja', 'output.workspace.details', blankT) !== 'output.workspace.details')
}

// ── C) mirror type + reducer through ui/updateWorkspaceState ───────────────
{
  const err = { message: 'ready-timeout: skills out of date', fatiaoCode: 'E_WORKSPACE_SPAWN_FAILED' }
  const crashedMap = mirrorMod.applyWorkspaceState(undefined, {
    root: '/proj',
    status: 'crashed',
    lastError: err,
    restarts: 4,
  })
  check('reducer: lastError is mirrored into session.workspaces[root]', crashedMap['/proj'].lastError.message === err.message)
  check('reducer: fatiaoCode is preserved', crashedMap['/proj'].lastError.fatiaoCode === 'E_WORKSPACE_SPAWN_FAILED')
  check('reducer: restarts is mirrored', crashedMap['/proj'].restarts === 4)
  const restartPush = mirrorMod.applyWorkspaceState(crashedMap, { root: '/proj', status: 'starting' })
  check('reducer: a later partial push keeps lastError', restartPush['/proj'].lastError.message === err.message)
  check('reducer: a later partial push keeps restarts', restartPush['/proj'].restarts === 4)
  check(
    'reducer: an identical (fresh-object) lastError is a no-op — no re-render storm',
    mirrorMod.applyWorkspaceState(crashedMap, { root: '/proj', status: 'crashed', lastError: { ...err }, restarts: 4 }) ===
      crashedMap,
  )
  const changed = mirrorMod.applyWorkspaceState(crashedMap, { root: '/proj', lastError: { message: 'other' } })
  check('reducer: a DIFFERENT message is a real state change', changed !== crashedMap && changed['/proj'].lastError.message === 'other')
  check(
    'workspaceMirrorOf() reads through the full mirror type (panel sees lastError)',
    mirrorMod.workspaceMirrorOf({ '/proj': crashedMap['/proj'] }, '/proj').lastError.message === err.message,
  )
}
{
  const src = readFileSync(MIRROR_TS, 'utf8')
  check('reducer source forwards lastError to the merge', src.includes('lastError: action.lastError'))
  check('reducer source forwards restarts to the merge', src.includes('restarts: action.restarts'))
  check('WorkspaceTabState type carries lastError', /export type WorkspaceMirror = \{[\s\S]*?lastError\?: WorkspaceLastError/.test(src))
  check('WorkspaceTabState type carries restarts', /export type WorkspaceMirror = \{[\s\S]*?restarts\?: number/.test(src))
}

// ── D) i18n: zh + en + every shipped pack, and the zh fallback ─────────────
{
  const i18n = await import(pathToFileURL(join(here, '..', 'i18n', 'i18n.ts')).href)
  for (const loc of ['zh', 'en']) {
    check(`${loc}: output.workspace.statusCrashed resolves`, i18n.t(loc, 'output.workspace.statusCrashed') !== 'output.workspace.statusCrashed')
    check(`${loc}: output.workspace.restarts resolves`, i18n.t(loc, 'output.workspace.restarts') !== 'output.workspace.restarts')
    check(`${loc}: output.workspace.details resolves`, i18n.t(loc, 'output.workspace.details') !== 'output.workspace.details')
  }
  check(
    'restarts copy interpolates {n} (zh + en)',
    i18n.t('zh', 'output.workspace.restarts', { n: 7 }).includes('7') &&
      i18n.t('en', 'output.workspace.restarts', { n: 7 }).includes('7'),
  )
  check(
    'both new keys are whitelisted in MESSAGE_KEYS (packs may override them)',
    i18n.MESSAGE_KEYS.has('output.workspace.restarts') && i18n.MESSAGE_KEYS.has('output.workspace.details'),
  )

  // Fallback: a locale with NO dictionary, and a dictionary/overlay that OMITS the key, must both yield real copy
  // (the zh/en base dict) — never '' and never the raw key.
  const noPack = i18n.t('xx-none', 'output.workspace.restarts', { n: 1 })
  check('a locale with no pack falls back to real copy (never empty)', noPack.length > 0 && noPack !== 'output.workspace.restarts')
  i18n.resetLocaleOverlays()
  i18n.registerLocaleStrings('xx-partial', { 'output.workspace.details': 'D' })
  const partial = i18n.t('xx-partial', 'output.workspace.restarts', { n: 2 })
  check('a pack that omits the key falls back to real copy, not ""', partial.length > 0 && partial !== '')
  check('a pack that omits the key never prints the raw key', partial !== 'output.workspace.restarts')
  i18n.resetLocaleOverlays()

  const localesDir = join(repoRoot, 'apps', 'desktop', 'src', 'renderer', 'src', 'i18n', 'locales')
  const localeFiles = readdirSync(localesDir).filter((d) => d.endsWith('.json'))
  check(`every shipped built-in locale dictionary is covered (${localeFiles.length} files)`, localeFiles.length >= 7)
  for (const fileName of localeFiles) {
    const code = fileName.replace(/\.json$/, '')
    const rows = JSON.parse(readFileSync(join(localesDir, fileName), 'utf8'))
    check(
      `built-in ${code}: output.workspace.restarts non-empty with {n}`,
      typeof rows['output.workspace.restarts'] === 'string' &&
        rows['output.workspace.restarts'].length > 0 &&
        /\{n\}/.test(rows['output.workspace.restarts']),
    )
    check(
      `built-in ${code}: output.workspace.details non-empty`,
      typeof rows['output.workspace.details'] === 'string' && rows['output.workspace.details'].length > 0,
    )
  }
}

for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })

console.log(`\nWorkspacePanel.crashed.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`WorkspacePanel.crashed.selfcheck: ${failed} FAILED${MUT ? ` (mutation ${MUT})` : ''}`)
  process.exit(1)
}
console.log('WorkspacePanel.crashed.selfcheck: ALL PASSED')
