#!/usr/bin/env node
/**
 * deck end-to-end selfcheck — the chain the skill actually walks:
 *   plan -> scaffold -> check -> render -> finalize
 *
 *   plain node:        node apps/desktop/src/main/tools/deck/deckE2E.selfcheck.mjs
 *   with the renderer: xvfb-run -a node_modules/.bin/electron --no-sandbox <same file>
 *
 * Plain node has no Electron, so the renderer half SKIPs (same shape as the fatiao-slides
 * skill suite, which SKIPs without python). The real assertions only mean something under
 * Electron, where the offscreen measurement and the page capture run.
 *
 * Why this exists: the stage selfchecks cover each stage in isolation, and the 2026-10-04
 * port shipped two defects that only a whole-chain run exposes —
 *   1. `import.meta.url` is empty in the CJS main bundle: catalog.resolveSkillRoot threw
 *      before any candidate was built, so scaffold died only in packaged builds;
 *   2. a bare Electron process quits when the last hidden window is destroyed
 *      (window-all-closed), so the *second* hidden window failed to load with ERR_FAILED —
 *      check-then-render in one process is exactly that shape.
 * Both were invisible to stage-level tests and to a probe that ran render before check.
 *
 * Electron ESM pitfall, hence the shape of this file: awaiting app.whenReady() from the
 * module's top-level-await chain deadlocks, because 'ready' is emitted only after the main
 * module finishes evaluating. Everything renderer-side therefore lives inside
 * app.whenReady().then(...).
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const isElectron = typeof process.versions['electron'] === 'string'

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const dirs = []
const cwd = mkdtempSync(joinPath(tmpdir(), 'fatiao-deck-e2e-'))
dirs.push(cwd)

function cleanup() {
  for (const d of dirs) {
    try {
      rmSync(joinPath(d, '.review'), { recursive: true, force: true })
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

function summary() {
  console.log(failed ? `\ndeckE2E.selfcheck: ${failed} FAILED` : '\ndeckE2E.selfcheck: all passed')
  return failed ? 1 : 0
}

const catalog = await import('./catalog.ts')
const { planPages, pickTheme } = await import('./plan.ts')
const { scaffoldHtml } = await import('./scaffold.ts')

const skillRoot = catalog.resolveSkillRoot()
check('resolveSkillRoot finds the skill assets', existsSync(joinPath(skillRoot, 'assets', 'base.css')))
check('resolveSkillRoot is not the empty string', skillRoot !== '')

const plan = planPages(
  { brief: '发条幻灯片端到端自检：把一件事讲清楚', pageCount: 8 },
  { cwd },
)
check('plan produced 8 pages', plan.length === 8)

const theme = pickTheme({ brief: '发条幻灯片端到端自检' }, { cwd })
const { html } = scaffoldHtml(plan, theme.theme, { skillRoot })
writeFileSync(joinPath(cwd, 'slides.html'), html, 'utf-8')
check('starter is a single self-contained file', html.includes('<div class="deck"') && !/<link\b/i.test(html))

/** Renderer half: needs a live Electron app. */
async function rendererChecks() {
  const { runGates } = await import('./gates.ts')
  const { renderDeck } = await import('./render.ts')
  const { finalizeCheck } = await import('./finalize.ts')
  const { deckStatus } = await import('./status.ts')

  // deck.status is the first call the skill makes; a throw here is what sends the model
  // down another route, so it must both work and never throw.
  const status = await deckStatus()
  check(`deck.status is not degraded (${status.degraded ? status.reason : 'ok'})`, status.ok && !status.degraded)
  check(`deck.status sees the live engine (${JSON.stringify(status.engine)})`, status.engine.available === true)
  const expectedThemeCount = catalog.listThemes(catalog.resolveSkillRoot()).length
  check(
    `deck.status sees the full catalog (${status.catalog.themes} themes / ${status.catalog.families} families)`,
    status.catalog.themes === expectedThemeCount && status.catalog.families === 37,
  )

  // check -> render in ONE process: the order the skill uses, and the order that broke.
  const checked = await runGates(html, { canvas: { w: 1920, h: 1080 } })
  check(`check is not degraded (${checked.degraded ? checked.reason : 'ok'})`, !checked.degraded)
  check(
    `check measured every planned page (${checked.pages.length}/${plan.length})`,
    checked.pages.length === plan.length,
  )
  check(`starter passes the deck's own gates (${checked.findings.length} findings)`, checked.findings.length === 0)

  const rendered = await renderDeck(html, { outDir: cwd, canvas: { w: 1920, h: 1080 } })
  check(`render is not degraded (${rendered.degraded ? rendered.reason : 'ok'})`, !rendered.degraded)
  check(
    `render captured a PNG per page (${rendered.pages.length}/${plan.length})`,
    rendered.pages.length === plan.length,
  )
  check(
    'every captured page has real bytes',
    // `png` is relative to .review/ (render.ts writes it under reviewDir(outDir))
    rendered.pages.every((p) => {
      const abs = joinPath(cwd, '.review', p.png)
      return existsSync(abs) && statSync(abs).size > 4000
    }),
  )

  const evidence = joinPath(cwd, '.review', 'render.json')
  check('render wrote .review/render.json', existsSync(evidence))
  if (existsSync(evidence)) {
    const parsed = JSON.parse(readFileSync(evidence, 'utf-8'))
    check('render.json has one entry per page', (parsed.pages ?? []).length === plan.length)
  }

  const verdict = await finalizeCheck(cwd, 'slides.html')
  check(
    `finalize accepts the fresh starter (${verdict.ok ? 'ok' : JSON.stringify(verdict.problems)})`,
    verdict.ok === true,
  )
}

if (isElectron) {
  const { app } = await import('electron')
  // Keep the process alive between the two hidden windows: otherwise the app quits as soon as
  // the first one is destroyed (window-all-closed) and the next load fails with ERR_FAILED.
  // The real app always has its own window, which is why this only bites a bare runner.
  app.on('window-all-closed', () => {})
  app.whenReady().then(async () => {
    try {
      await rendererChecks()
    } catch (e) {
      failed++
      console.log(`FAIL  renderer chain threw: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      cleanup()
    }
    app.exit(summary())
  })
} else {
  console.log('SKIP  deck end-to-end: no Electron (run under `xvfb-run -a node_modules/.bin/electron --no-sandbox`)')
  cleanup()
  process.exit(summary())
}
