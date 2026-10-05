#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/tools/deck/engine.selfcheck.mjs
//
// Engine-part coverage for the deck runtime (no Electron, no network): the no-spawn contract, the
// graceful degradation of `measureRaw`/`deckStatus`, and the finalize evidence contract on a
// fabricated `.review/` dir. The offscreen window itself is exercised by the parent's real
// xvfb+Electron end-to-end run, not here.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

const render = await jiti.import('./render.ts')
const gates = await jiti.import('./gates.ts')
const finalize = await jiti.import('./finalize.ts')
const status = await jiti.import('./status.ts')
const measure = await jiti.import('./measureInject.ts')

// ── no-spawn contract: the engine must not shell out to python or a browser ──
const L1_FILES = ['gates.ts', 'render.ts', 'finalize.ts', 'status.ts', 'measureInject.ts', 'deckTools.ts', 'preview.ts', 'themes.ts', 'plan.ts']
for (const file of L1_FILES) {
  const p = file === 'deckTools.ts' ? join(here, '..', file) : join(here, file)
  const src = readFileSync(p, 'utf-8')
  const importsChildProcess = /(?:from|require\()\s*['"]node:child_process['"]/.test(src)
  ok(!importsChildProcess, `${file}: no child_process import`)
  ok(!/\b(spawn|spawnSync|execFile|execSync)\s*\(/.test(src), `${file}: no process spawn call`)
  ok(!/playwright|puppeteer/i.test(src), `${file}: no playwright/puppeteer`)
}
{
  const src = readFileSync(join(here, 'render.ts'), 'utf-8')
  ok(/new el\.BrowserWindow/.test(src), 'render.ts creates a BrowserWindow (offscreen engine)')
  ok(/executeJavaScript/.test(src), 'render.ts runs the measurement via executeJavaScript')
  ok(/capturePage/.test(src), 'render.ts captures pages with capturePage')
}

// ── measurement script contract ──
ok(typeof measure.MEASURE_JS === 'string' && measure.MEASURE_JS.length > 500, 'MEASURE_JS is a non-trivial script')
ok(/querySelector\(['"]\.deck['"]\)/.test(measure.MEASURE_JS), 'MEASURE_JS scopes to the deck canvas')
ok(!measure.MEASURE_JS.includes('require(') && !measure.MEASURE_JS.includes('child_process'), 'MEASURE_JS has no node process access')
ok(!measure.MEASURE_JS.includes('`'), 'MEASURE_JS contains no backtick')

// ── engine availability under plain node ──
ok(render.engineAvailable().available === false, 'engineAvailable is false outside Electron')
const probed = await render.probeEngine()
ok(probed.available === false && typeof probed.reason === 'string', 'probeEngine reports unavailable with a reason')
const raw = await render.measureRaw('<div class="deck"><section class="slide" data-page="1">x</section></div>', { w: 1920, h: 1080 })
ok(raw === null, 'measureRaw returns null (does not throw) without Electron')

// ── pure helpers ──
ok(render.sha1Hex('abc') === 'a9993e364706816aba3e25717850c26c9cd0d89d', 'sha1Hex matches the known digest')
ok(render.reviewDir('/tmp/ws') === join('/tmp/ws', '.review'), 'reviewDir appends .review')
ok(render.renderJsonPath('/tmp/ws') === join('/tmp/ws', '.review', 'render.json'), 'renderJsonPath points at .review/render.json')
ok(render.readRenderJson('/tmp/definitely-missing-ws') === null, 'readRenderJson returns null when absent')

// ── registration contract: registerDeckTools() puts the nine names in the shared registry, and re-register is idempotent ──
{
  const deckTools = await jiti.import('../deckTools.ts')
  const registry = await jiti.import('../registry.ts')
  ok(deckTools.DECK_TOOL_NAMES.length === 9, 'DECK_TOOL_NAMES has the nine deck actions')
  ok(
    ['deck.status', 'deck.scaffold', 'deck.blocks', 'deck.addPage', 'deck.check', 'deck.render', 'deck.finalize', 'deck.themes', 'deck.preview'].every((n) => deckTools.DECK_TOOL_NAMES.includes(n)),
    'DECK_TOOL_NAMES is exactly status/scaffold/blocks/addPage/check/render/finalize/themes/preview',
  )
  deckTools.registerDeckTools()
  ok(deckTools.DECK_TOOL_NAMES.every((n) => !!registry.getTool(n)), 'registerDeckTools registers all nine deck actions')
  deckTools.registerDeckTools()
  ok(deckTools.DECK_TOOL_NAMES.every((n) => !!registry.getTool(n)), 'registerDeckTools is idempotent')
}

// ── picker-evidence contract: the frozen store name + tolerant reader (themes.ts) ──
{
  const themes = await jiti.import('./themes.ts')
  const planMod = await jiti.import('./plan.ts')
  ok(themes.PICKER_EVIDENCE_FILE === '.deck-picker.json', 'PICKER_EVIDENCE_FILE is the frozen name (themes.ts)')
  ok(typeof themes.readPickerEvidence === 'function', 'readPickerEvidence is exported from themes.ts')
  ok(typeof themes.recordPickerEvidence === 'function', 'recordPickerEvidence is exported from themes.ts')
  ok(
    typeof planMod.readPickerEvidence !== 'function' && typeof planMod.recordPickerEvidence !== 'function',
    'plan.ts no longer carries the picker-evidence store',
  )
  const cwd = mkdtempSync(join(tmpdir(), 'fatiao-deck-evidence-'))
  const empty = themes.readPickerEvidence(join(tmpdir(), 'fatiao-none-' + process.pid))
  ok(empty.themes.size === 0, 'readPickerEvidence tolerates an absent file')
  themes.recordPickerEvidence(cwd, ['tokyo-night', 'poster-acid'])
  themes.recordPickerEvidence(cwd, ['poster-acid', 'nord'])
  const round = themes.readPickerEvidence(cwd)
  ok(
    ['tokyo-night', 'poster-acid', 'nord'].every((t) => round.themes.has(t)) && round.themes.size === 3,
    'recordPickerEvidence merges + dedupes',
  )
  const raw = JSON.parse(readFileSync(join(cwd, themes.PICKER_EVIDENCE_FILE), 'utf-8'))
  ok(raw.v === 1 && Array.isArray(raw.themes) && typeof raw.at === 'number', 'evidence JSON shape is {v:1,themes:[...],at:number}')
  rmSync(cwd, { recursive: true, force: true })
}

// ── deck.status never throws ──
{
  const st = await status.deckStatus()
  ok(st.ok === true, 'deckStatus returns ok:true')
  ok(typeof st.degraded === 'boolean', 'deckStatus carries a degraded flag')
  ok(st.engine && typeof st.engine.available === 'boolean', 'deckStatus reports engine availability')
}

// ── runGates degrades without throwing ──
{
  const res = await gates.runGates('<div class="deck"><section class="slide" data-page="1">x</section></div>', { canvas: { w: 1920, h: 1080 } })
  ok(res.degraded === true && Array.isArray(res.findings), 'runGates degrades with findings, no throw')
}

// ── finalize evidence contract on a fabricated render dir ──
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-deck-finalize-'))
  const review = join(ws, '.review')
  mkdirSync(join(review, 'pages'), { recursive: true })
  const png = Buffer.from('fake-png-bytes')
  writeFileSync(join(review, 'pages', 'page-1.png'), png)
  const deckPath = join(ws, 'slides.html')
  const deckHtml = '<div class="deck"><section class="slide" data-page="1">x</section></div>'
  writeFileSync(deckPath, deckHtml)
  const evidence = {
    deckSha: render.sha1Hex(deckHtml),
    canvas: { w: 1920, h: 1080 },
    createdAt: Date.now(),
    pages: [{ page: 1, file: 'pages/page-1.png', pngSha1: render.sha1Hex(png), pngBytes: png.length, metrics: {}, findings: [] }],
    findings: [],
    engine: 'electron-offscreen',
  }
  writeFileSync(join(review, 'render.json'), JSON.stringify(evidence))
  const good = await finalize.finalizeCheck(ws, deckPath)
  ok(good.ok === true && good.problems.length === 0, 'finalizeCheck passes matching evidence')
  ok(/record semantics/.test(good.note), 'finalizeCheck documents the missing record semantics')

  // stale sha -> fail
  evidence.pages[0].pngSha1 = render.sha1Hex('different')
  writeFileSync(join(review, 'render.json'), JSON.stringify(evidence))
  const stale = await finalize.finalizeCheck(ws, deckPath)
  ok(stale.ok === false && stale.problems.some((p) => /sha1 mismatch/.test(p)), 'finalizeCheck fails a stale PNG sha1')

  // blocker finding -> fail
  evidence.pages[0].pngSha1 = render.sha1Hex(png)
  evidence.findings = [{ rule: 'H5', severity: 'blocker', slide: null, description: 'no canvas', anchor: 'd', suggested_fix: 'x', fix_class: 'structure' }]
  writeFileSync(join(review, 'render.json'), JSON.stringify(evidence))
  const blocked = await finalize.finalizeCheck(ws, deckPath)
  ok(blocked.ok === false && blocked.problems.some((p) => /H5/.test(p)), 'finalizeCheck fails on a blocker finding')

  // missing evidence -> fail
  const missing = await finalize.finalizeCheck(join(tmpdir(), 'fatiao-deck-none-' + Date.now()), deckPath)
  ok(missing.ok === false && /deck.render first/.test(missing.problems[0]), 'finalizeCheck fails when no evidence exists')
}

console.log(`\n${n} checks passed`)
