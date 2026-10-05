#!/usr/bin/env node
/**
 * deck end-to-end selfcheck — the chain the skill actually walks:
 *   scaffold (shell) -> addPage a block per page -> check -> render -> finalize
 *
 *   plain node:        node apps/desktop/src/main/tools/deck/deckE2E.selfcheck.mjs
 *   with the renderer: xvfb-run -a node_modules/.bin/electron --no-sandbox <same file>
 *
 * Plain node has no Electron, so the renderer half SKIPs; the static gate still runs
 * (runGates degrades and returns the static findings).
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
const { scaffoldHtml, loadBlockSection } = await import('./scaffold.ts')
const { runGates } = await import('./gates.ts')

const skillRoot = catalog.resolveSkillRoot()
check('resolveSkillRoot finds the skill assets', existsSync(joinPath(skillRoot, 'assets', 'base.css')))
check('resolveSkillRoot is not the empty string', skillRoot !== '')
const blocks = catalog.readBlocksIndex(skillRoot)
check('the block catalog is readable', !!blocks && blocks.length > 0)

const brief = '发条幻灯片端到端自检：把一件事讲清楚'
const plan = planPages({ brief, pageCount: 8 }, { cwd })
check('plan produced 8 pages', plan.length === 8)
check('plan pages carry no family (agent picks them)', plan.every((p) => p.family === ''))
const planAgain = planPages({ brief, pageCount: 8 }, { cwd })
check('same brief -> identical skeleton (deterministic)', plan.map((p) => p.kind).join('|') === planAgain.map((p) => p.kind).join('|'))
// Catalog search offers alternatives for one role — the variety the agent has.
const coverChoices = catalog.filterBlocks(blocks, { role: 'cover' })
check(`the catalog offers multiple cover blocks (${coverChoices.length})`, coverChoices.length >= 2)

const theme = pickTheme({ brief }, { cwd })
const { html: shell } = scaffoldHtml(plan, theme.theme, { skillRoot })
check('shell is a single self-contained file', shell.includes('<div class="deck"') && !/<link\b/i.test(shell))
check('shell ships no pages yet', !shell.includes('<section data-page="'))

// Land one catalog block per page (what deck.addPage does, minus the tool wrapper).
// Preference lists keep the E2E stable while the catalog is rewritten by sibling lanes;
// every pick still has to be a loadable catalog member.
const used = []
const availByRole = (role) => catalog.filterBlocks(blocks ?? [], { role }).map((b) => b.slug)
const loadable = (slug) => {
  try {
    loadBlockSection(skillRoot, slug, { page: 1, active: true })
    return true
  } catch {
    return false
  }
}
const pickRole = (role, preferred) => {
  const avail = availByRole(role)
  for (const s of [...preferred, ...avail]) {
    if (!avail.includes(s) || used.includes(s) || !loadable(s)) continue
    used.push(s)
    return s
  }
  throw new Error(`no loadable ${role} block in the catalog`)
}
const chosen = plan.map((p) =>
  p.role === 'cover'
    ? pickRole('cover', ['cover-split', 'cover'])
    : p.role === 'closing'
      ? pickRole('closing', ['cta-closing', 'cta'])
      : pickRole('body', ['hero-number', 'steps-vertical', 'table-sparse', 'kpi-row', 'agenda', 'timeline-h', 'asym-2-1', 'bar-list', 'colophon', 'team-grid']),
)
const sections = chosen.map((slug, i) => loadBlockSection(skillRoot, slug, { page: i + 1, active: i === 0 }))
const marker = '<div class="deck" data-w="1920" data-h="1080">\n</div>'
check('the shell exposes the empty deck canvas marker', shell.includes(marker))
const html = shell.replace(marker, `<div class="deck" data-w="1920" data-h="1080">\n${sections.join('\n')}\n</div>`)
writeFileSync(joinPath(cwd, 'slides.html'), html, 'utf-8')
check('assembled deck has one section per page', (html.match(/<section data-page="/g) ?? []).length === plan.length)

/** Static leg: runs in plain node too (runGates degrades, static findings remain). */
async function staticChecks() {
  const blocksMap = catalog.blockRoleMap(blocks ?? [])
  const res = await runGates(html, { canvas: { w: 1920, h: 1080 }, blocks: blocksMap })
  const major = res.findings.filter((f) => f.severity === 'blocker' || f.severity === 'major')
  check(`assembled deck passes the static gates (${major.length} blocker/major)`, major.length === 0)
  if (major.length) console.log(`      ${major.map((f) => `${f.rule} p${f.slide}: ${f.description}`).join('\n      ')}`)
}

/** Renderer half: needs a live Electron app. */
async function rendererChecks() {
  const { renderDeck } = await import('./render.ts')
  const { finalizeCheck } = await import('./finalize.ts')
  const { deckStatus } = await import('./status.ts')

  const status = await deckStatus()
  check(`deck.status is not degraded (${status.degraded ? status.reason : 'ok'})`, status.ok && !status.degraded)
  check(`deck.status sees the live engine (${JSON.stringify(status.engine)})`, status.engine.available === true)
  const expectedThemeCount = catalog.listThemes(catalog.resolveSkillRoot()).length
  check(
    `deck.status sees the full catalog (${status.catalog.themes} themes / ${status.catalog.families} families)`,
    status.catalog.themes === expectedThemeCount && status.catalog.families === 37,
  )

  const checked = await runGates(html, { canvas: { w: 1920, h: 1080 }, blocks: catalog.blockRoleMap(blocks ?? []) })
  check(`check is not degraded (${checked.degraded ? checked.reason : 'ok'})`, !checked.degraded)
  check(`check measured every planned page (${checked.pages.length}/${plan.length})`, checked.pages.length === plan.length)
  check(`assembled deck passes the computed gates (${checked.findings.length} findings)`, checked.findings.length === 0)

  const rendered = await renderDeck(html, { outDir: cwd, canvas: { w: 1920, h: 1080 } })
  check(`render is not degraded (${rendered.degraded ? rendered.reason : 'ok'})`, !rendered.degraded)
  check(`render captured a PNG per page (${rendered.pages.length}/${plan.length})`, rendered.pages.length === plan.length)
  check(
    'every captured page has real bytes',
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
  check(`finalize accepts the assembled deck (${verdict.ok ? 'ok' : JSON.stringify(verdict.problems)})`, verdict.ok === true)
}

await staticChecks()

if (isElectron) {
  const { app } = await import('electron')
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
  console.log('SKIP  deck render chain: no Electron (run under `xvfb-run -a node_modules/.bin/electron --no-sandbox`)')
  cleanup()
  process.exit(summary())
}
