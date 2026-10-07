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
check('source references the L1 install body via i18n', src.includes("t(locale, 'output.workspace.missingToolchainBody'"))
check('source references the L1 install heading via i18n', src.includes("t(locale, 'output.workspace.missingToolchain'"))
check('source references the copy-command label via i18n', src.includes("t(locale, 'output.workspace.copyInstallCmd'"))
check('source references the docs link label via i18n', src.includes("t(locale, 'output.workspace.docsLink'"))
check('source routes status pills through workspaceStatusKey()', /workspaceStatusKey\(status\)/.test(src))
check('source references the restart label via i18n', src.includes("t(locale, 'output.workspace.restart'"))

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
const workspaceRootBasename = evalFn('workspaceRootBasename')
const splitInstallSteps = evalFn('splitInstallSteps')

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

// ── C) pure behaviour: project-dir basename ─────────────────────────────────
{
  check("posix basename('/a/b/proj') === 'proj'", workspaceRootBasename('/a/b/proj') === 'proj')
  check("windows basename('C:\\\\a\\\\proj') === 'proj'", workspaceRootBasename('C:\\a\\proj') === 'proj')
  check("trailing slash tolerated", workspaceRootBasename('/a/b/proj/') === 'proj')
}

// ── D) the localized install body carries EXACTLY 3 numbered steps ──────────
{
  const i18n = await import('../i18n/i18n.ts')
  const body = i18n.t('zh', 'output.workspace.missingToolchainBody', { docs: 'https://open-slide.dev/docs' })
  const steps = splitInstallSteps(body)
  check('localized install body yields 3 numbered steps', steps.length === 3)
  if (steps.length !== 3) console.error('      steps =', JSON.stringify(steps))
  check('step 1 mentions installing Node.js', /1\)/.test(steps[0] ?? ''))
  check('step 2 mentions the open-slide template/project', /2\)/.test(steps[1] ?? ''))
  check('step 3 mentions installing dependencies', /3\)/.test(steps[2] ?? ''))
  check('the {docs} placeholder is filled', body.includes('https://open-slide.dev/docs'))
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
