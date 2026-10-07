#!/usr/bin/env node
/**
 * WorkspacePanel.selfcheck.mjs — Lane L3 renderer gate.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/output/WorkspacePanel.selfcheck.mjs
 *
 * No jsdom here. The gate is therefore two-pronged:
 *   A) SOURCE-level asserts — the panel routes every user-visible string through
 *      i18n (`t(locale, 'output.workspace.*')`) and contains NO Chinese literal.
 *   B) PURE-function behaviour — the "status → show install guidance" decision
 *      (and the basename/step helpers) are sliced verbatim out of the real
 *      `.tsx` and evaluated here (TS annotations stripped), so a regression in
 *      the shipped source fails these asserts even if the source-text guards
 *      were edited (same technique as typewriterSeed.selfcheck.mjs).
 *
 * Negative control: `FATIAO_L3_NEGCTL=1` makes the install-guidance expectation
 * deliberately wrong; the real assert then fires and the process exits 1.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const TSX = join(here, 'WorkspacePanel.tsx')
const src = readFileSync(TSX, 'utf8')

const NEG = process.env.FATIAO_L3_NEGCTL || ''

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

// ── A) source-level: i18n only, no hardcoded Chinese ────────────────────────
check('source references the toolchain notice body via i18n', src.includes("t(locale, 'output.workspace.missingToolchainBody'"))
check('source references the toolchain notice heading via i18n', src.includes("t(locale, 'output.workspace.missingToolchain'"))
check('source references the retry label via i18n', src.includes("t(locale, 'output.workspace.retry'"))
check('source routes status pills through workspaceStatusKey()', /workspaceStatusKey\(status\)/.test(src))
check(
  'source gates the status address + pill on showsWorkspaceStatusText (R7)',
  /showStatusText &&/.test(src) && /showsWorkspaceStatusText\(status\)/.test(src),
)
check(
  'source does NOT render export/restart buttons (user ask: export lives in the editor menu)',
  !src.includes("'output.workspace.exportPdf'") && !src.includes("'output.workspace.exportPptx'") && !src.includes("'output.workspace.restart'"),
)
// R1: the panel must not surface the third-party brand or its docs URL, and must
// not hand the user a copy-paste install command list (the Agent installs it).
check('source carries no open-slide brand / docs URL', !/open-slide/i.test(src))
check(
  'source no longer renders a copy-command or docs link (retry only)',
  !src.includes('output.workspace.copyInstallCmd') && !src.includes('output.workspace.docsLink'),
)

// No CJK ideographs anywhere in the component (copy must be i18n-only).
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const cjkHits = src
  .split('\n')
  .map((line, i) => ({ line, i }))
  .filter(({ line }) => CJK.test(line))
  .map(({ line, i }) => `${i + 1}: ${line.trim()}`)
check('WorkspacePanel.tsx contains NO hardcoded Chinese (CJK)', cjkHits.length === 0)
if (cjkHits.length) console.error('      CJK lines:\n      ' + cjkHits.join('\n      '))

// ── helper: slice a function block out of the .tsx and eval it (TS stripped) ─
function evalFn(name) {
  // Grab `export function name(...) { ... }` with brace matching.
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start > 0, `${name} must exist in WorkspacePanel.tsx`)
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
  let block = src.slice(start, end)
  // Strip TS-only bits: a param/return type annotation on the head + `: Type`
  // annotations inside the body (`const x: T = `).
  block = block
    .replace(/^function\s+\w+\s*\(([^)]*)\)\s*:\s*[A-Za-z<>|\[\] .'"]+\s*\{/, (m, params) =>
      `function ${name}(${params.replace(/:\s*[A-Za-z<>|\[\] .'"]+/g, '')}) {`,
    )
    .replace(/:\s*\b(string|number|boolean|WorkspaceStatus)\b(\s*[)=,;])/g, '$2')
  // eslint-disable-next-line no-new-func
  return new Function(`${block}; return ${name}`)()
}

const showsInstallGuidance = evalFn('showsInstallGuidance')
const showsStatusSurface = evalFn('showsStatusSurface')
const showsWorkspaceStatusText = evalFn('showsWorkspaceStatusText')
const workspaceRootBasename = evalFn('workspaceRootBasename')

// ── B) pure behaviour: which statuses show the install guidance ─────────────
{
  const expected = NEG === '1' ? false : true
  check(`unavailable ⇒ shows install guidance (${expected})`, showsInstallGuidance('unavailable') === expected)
  check('starting ⇒ NO install guidance', showsInstallGuidance('starting') === false)
  check('crashed ⇒ NO install guidance', showsInstallGuidance('crashed') === false)
  check('ready ⇒ NO install guidance', showsInstallGuidance('ready') === false)
  check('stopped ⇒ NO install guidance', showsInstallGuidance('stopped') === false)
  check('probing ⇒ NO install guidance', showsInstallGuidance('probing') === false)

  check('starting shows a blocking surface', showsStatusSurface('starting') === true)
  check('crashed shows a blocking surface', showsStatusSurface('crashed') === true)
  check('unavailable shows a blocking surface', showsStatusSurface('unavailable') === true)
  check('ready does NOT show a blocking surface', showsStatusSurface('ready') === false)
}

// ── B2) R7: normal state must NOT render the address / status pill ───────────
{
  check('ready ⇒ NO status address / pill text', showsWorkspaceStatusText('ready') === false)
  check('starting ⇒ status text kept', showsWorkspaceStatusText('starting') === true)
  check('crashed ⇒ status text kept', showsWorkspaceStatusText('crashed') === true)
  check('unavailable ⇒ status text kept', showsWorkspaceStatusText('unavailable') === true)
  check('probing ⇒ status text kept', showsWorkspaceStatusText('probing') === true)
  check('stopped ⇒ status text kept', showsWorkspaceStatusText('stopped') === true)
  // The failure surfaces still render their message (self-rescue copy).
  check('crashed surface still prints the URL', src.includes('{mirror?.url ?? \'\'}'))
  check('unavailable surface still prints the toolchain notice', src.includes('missingToolchainBody'))
}

// ── C) pure behaviour: project-dir basename ─────────────────────────────────
{
  check("posix basename('/a/b/proj') === 'proj'", workspaceRootBasename('/a/b/proj') === 'proj')
  check("windows basename('C:\\\\a\\\\proj') === 'proj'", workspaceRootBasename('C:\\a\\proj') === 'proj')
  check("trailing slash tolerated", workspaceRootBasename('/a/b/proj/') === 'proj')
}

// ── D) the localized toolchain notice: brand-free, no manual command list ────
{
  const i18n = await import('../i18n/i18n.ts')
  const bodyZh = i18n.t('zh', 'output.workspace.missingToolchainBody')
  const bodyEn = i18n.t('en', 'output.workspace.missingToolchainBody')
  check('zh toolchain notice names Node.js', /Node\.js/.test(bodyZh))
  check('en toolchain notice names Node.js', /Node\.js/.test(bodyEn))
  check('zh toolchain notice teaches no numbered manual steps', !/^\s*\d+\)/m.test(bodyZh))
  check('en toolchain notice teaches no numbered manual steps', !/^\s*\d+\)/m.test(bodyEn))
  check('zh toolchain notice carries no open-slide brand', !/open-slide/i.test(bodyZh))
  check('en toolchain notice carries no open-slide brand', !/open-slide/i.test(bodyEn))
  check('zh toolchain notice points at the Agent', /Agent/.test(bodyZh))
  check('en toolchain notice points at the Agent', /Agent/.test(bodyEn))
  check('zh notAProject copy is the Fatiao wording', i18n.t('zh', 'output.workspace.notAProject').includes('发条'))
  check('en notAProject copy is the Fatiao wording', /Fatiao/.test(i18n.t('en', 'output.workspace.notAProject')))
  check(
    'retry key resolves in zh + en (not the raw key)',
    i18n.t('zh', 'output.workspace.retry') !== 'output.workspace.retry' &&
      i18n.t('en', 'output.workspace.retry') !== 'output.workspace.retry',
  )
}

// ── E) source-level: the IPC effects must not depend on `dispatch` identity ───
// `dispatch` is re-created every render (it closes over `store`), so listing it
// in an effect's deps re-runs the effect on every push → the ~37 pushes/s IPC
// storm. Guard both components against a re-introduction.
{
  const shell = readFileSync(join(here, 'editors', 'ArtifactEditorShell.tsx'), 'utf8')
  check('WorkspacePanel uses dispatchRef.current for the mirrored push', src.includes('dispatchRef.current({'))
  check('WorkspacePanel does not list `dispatch` in an effect dep array', !/\], \[[^\]]*\bdispatch\b[^\]]*\]\)/.test(src) && !/\}, \[[^\]]*\bdispatch\b[^\]]*\]\)/.test(src))
  check('ArtifactEditorShell uses dispatchRef.current for workspace:open', shell.includes('dispatchRef.current({'))
  check('ArtifactEditorShell does not list `dispatch` in an effect dep array', !/\}, \[[^\]]*\bdispatch\b[^\]]*\]\)/.test(shell))
}

console.log(`\nWorkspacePanel.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`WorkspacePanel.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('WorkspacePanel.selfcheck: ALL PASSED')
