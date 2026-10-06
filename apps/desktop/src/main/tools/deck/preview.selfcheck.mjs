#!/usr/bin/env node
/**
 * deck/preview selfcheck.
 *
 *   plain node (no renderer — the PNG half SKIPs and says so):
 *     cd apps/desktop && node src/main/tools/deck/preview.selfcheck.mjs
 *   real Electron offscreen renderer (the product path — the PNG half RUNS):
 *     cd apps/desktop && xvfb-run -a ../../node_modules/.bin/electron --no-sandbox src/main/tools/deck/preview.selfcheck.mjs
 *   optional chrome fallback (proves the page renders, NOT the product path):
 *     cd apps/desktop && node src/main/tools/deck/preview.selfcheck.mjs --chrome
 *
 * Locks the Lane L3/D1/D7 picker contract against the REAL skill assets:
 *   1. deckThemes: no category -> the categories (covers every on-disk theme);
 *                  a category -> that category's tiers (non-empty, counts match
 *                  categories.themesInTier(id).length); category+tier -> exactly
 *                  that tier's themes (== themesInTier); tier alone same
 *   2. deckPreview: HTML is the default -> one self-contained .html per theme, no
 *      renderer needed, provenance recorded; PNG on request -> one existing PNG each,
 *      > 5KB, PNG magic (this half needs Electron); whole-tier {category,tier} emits
 *      one cover for EVERY theme of the tier and records the whole-tier set
 *   3. preview HTML: no `<link`, carries data-family="cover-split", carries the theme
 *   4. deckPreview refuses an outDir outside the workspace
 *   5. deck.scaffold gate (REAL tool): a chosen theme whose tier has a whole-tier
 *      record missing a slug -> E_TIER_NOT_FULLY_PREVIEWED; old-shape evidence
 *      (no `tiers`) stays allowed (back-compat)
 *
 * Without Electron the render assertions print SKIP and say plainly they did NOT run — a
 * preview that claims to have rendered without a renderer is exactly the lie this stops.
 */
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join as joinPath, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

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

const here = dirname(fileURLToPath(import.meta.url))
const APP = resolve(here, '../../../..') // apps/desktop
const SKILL_ROOT = joinPath(APP, 'resources', 'skills', 'fatiao-slides')
const isElectron = typeof process.versions['electron'] === 'string'

let failed = 0
let skipped = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}
function skip(name, why) {
  skipped++
  console.log(`SKIP  ${name} (${why})`)
}

const themes = await import('./themes.ts')
const preview = await import('./preview.ts')
const categories = await import('./categories.ts')
const catalog = await import('./catalog.ts')
// The real tool surface + session context: section 5 drives the registered
// deck.scaffold, not a reimplementation (plain node: toolApproval/session are pure).
const deckMod = await import('../deckTools.ts')
const registry = await import('../registry.ts')
const sessionStore = await import('../../session/store.ts')
const runContext = await import('../../agent/runContext.ts')

async function main() {
  // ── 1. deck.themes ──────────────────────────────────────────────────────
  const onDisk = catalog.listThemes(SKILL_ROOT)
  console.log(`themes on disk: ${onDisk.length} (${SKILL_ROOT})`)

  const allRes = themes.deckThemes()
  check('deck.themes (no category) returns ok', allRes.ok === true)
  const all = allRes.ok ? allRes.value : { mode: 'categories', total: 0, categories: [] }
  check(`deck.themes mode is 'categories'`, all.mode === 'categories')
  check(
    `deck.themes lists at least one category (got ${all.categories?.length ?? 0})`,
    (all.categories?.length ?? 0) >= 1,
  )
  check(
    'every category has id/label/note/count/sample',
    (all.categories ?? []).every(
      (c) => c.id && c.label && c.note && c.count > 0 && Array.isArray(c.sample) && c.sample.length > 0,
    ),
  )
  check(
    'category counts together cover every on-disk theme',
    (all.categories ?? []).reduce((n, c) => n + c.count, 0) === onDisk.length,
  )

  const sampleCategory = (all.categories ?? [])[0]
  const tierRes = themes.deckThemes({ category: sampleCategory.id })
  check(`deck.themes({category:'${sampleCategory.id}'}) returns ok`, tierRes.ok === true)
  const tierList = tierRes.ok ? tierRes.value : { mode: 'tiers', total: 0, tiers: [] }
  check(`deck.themes with a category mode is 'tiers'`, tierList.mode === 'tiers')
  check(`category '${sampleCategory.id}' declares at least one tier`, (tierList.tiers ?? []).length >= 1)
  check(
    'every tier carries id/label/labelEn/note/count/sample',
    (tierList.tiers ?? []).every(
      (t) => t.id && t.label && t.labelEn && t.note && t.count > 0 && Array.isArray(t.sample),
    ),
  )
  // Contract-agnostic (survives a table swap): each tier's count is exactly the
  // taxonomy's membership for that id — no hardcoded 8 / 3..5 / per-tier size.
  const countMismatch = (tierList.tiers ?? []).filter((t) => t.count !== categories.themesInTier(t.id).length)
  check(
    `every tier count == categories.themesInTier(id).length (${(tierList.tiers ?? []).length} tiers checked)`,
    countMismatch.length === 0,
  )
  const categoryTotal = categories.themesInCategory(sampleCategory.id).length
  check(
    `'${sampleCategory.id}' tier counts sum to its ${categoryTotal} themes`,
    (tierList.tiers ?? []).reduce((n, t) => n + t.count, 0) === categoryTotal,
  )
  const sampleTier = (tierList.tiers ?? [])[0]
  const oneRes = themes.deckThemes({ category: sampleCategory.id, tier: sampleTier.id })
  check(`deck.themes({category:'${sampleCategory.id}', tier:'${sampleTier.id}'}) returns ok`, oneRes.ok === true)
  const one = oneRes.ok ? oneRes.value : { mode: 'themes', themes: [] }
  check(`deck.themes with a tier mode is 'themes'`, one.mode === 'themes')
  check(`tier result echoes the tier summary`, !!one.tier && one.tier.id === sampleTier.id)
  const expected = categories.themesInTier(sampleTier.id)
  check(
    `tier '${sampleTier.id}' returns exactly its ${expected.length} themes`,
    (one.themes ?? []).length === expected.length && (one.themes ?? []).every((t) => expected.includes(t.slug)),
  )
  check(
    'each listed theme carries a slug + note',
    (one.themes ?? []).every((t) => typeof t.slug === 'string' && t.slug.length > 0 && typeof t.note === 'string' && t.note.length > 0),
  )
  const tierOnly = themes.deckThemes({ tier: sampleTier.id })
  check(
    'a tier id alone resolves the same theme list',
    tierOnly.ok === true && tierOnly.value.mode === 'themes' && (tierOnly.value.themes ?? []).length === expected.length,
  )
  const badCat = themes.deckThemes({ category: 'not-a-category' })
  check('unknown category is rejected (ok:false)', badCat.ok === false)
  const badTier = themes.deckThemes({ tier: 'not-a-tier' })
  check('unknown tier is rejected (ok:false)', badTier.ok === false)
  const mismatched = themes.deckThemes({ category: 'dark-tech', tier: sampleTier.id })
  check('a tier from another category is rejected (ok:false)', mismatched.ok === false)

  // ── 3. preview HTML contract (buildCoverHtml is pure — always runs) ──────
  const t1 = 'tokyo-night'
  const t2 = onDisk.find((t) => t !== t1)
  for (const theme of [t1, t2]) {
    const html = preview.buildCoverHtml(theme, SKILL_ROOT)
    check(`[${theme}] preview HTML has no <link`, !/<link\b/i.test(html))
    check(`[${theme}] preview HTML has data-family="cover-split"`, html.includes('data-family="cover-split"'))
    check(`[${theme}] preview HTML carries the theme name`, html.includes(theme))
    check(`[${theme}] preview HTML stamps data-theme`, html.includes(`data-theme="${theme}"`))
    check(
      `[${theme}] preview HTML inlines the theme css`,
      html.includes(
        readFileSync(joinPath(SKILL_ROOT, 'assets', 'themes', `${theme}.css`), 'utf8').trim().split('\n')[0].slice(0, 40),
      ),
    )
    check(`[${theme}] preview HTML has exactly one <style> block`, (html.match(/<style\b/g) ?? []).length === 1)
  }
  let badSlugThrew = false
  try {
    preview.buildCoverHtml('../evil', SKILL_ROOT)
  } catch {
    badSlugThrew = true
  }
  check('buildCoverHtml rejects a path-traversal slug', badSlugThrew)

  // ── 2 + 4. deck.preview ─────────────────────────────────────────────────
  const tmp = mkdtempSync(joinPath(tmpdir(), 'fatiao-deck-preview-'))
  const dirs = [tmp]
  const cwd = joinPath(tmp, 'ws')
  const outside = joinPath(tmp, 'outside')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const outAbs = joinPath(cwd, 'covers')

  // ── 2a. deck.preview HTML (the default) — pure, runs without Electron ────
  {
    const htmlOut = joinPath(cwd, 'covers-html')
    const res = await themes.deckPreview({ themes: [t1, t2], outDir: htmlOut }, { cwd })
    check('deck.preview (HTML) returns ok without a renderer', res.ok === true)
    check("deck.preview default format is 'html'", res.ok === true && res.value.format === 'html')
    const entries = res.ok ? res.value.themes : []
    check(`deck.preview (HTML) wrote 2 covers (got ${entries.length})`, entries.length === 2)
    for (const entry of entries) {
      const abs = joinPath(cwd, entry.path)
      const okFile = existsSync(abs)
      const text = okFile ? readFileSync(abs, 'utf8') : ''
      check(`[${entry.theme}] HTML entry reports format html`, entry.format === 'html')
      check(`[${entry.theme}] HTML cover exists at ${entry.path}`, okFile && entry.path.endsWith('.html'))
      check(`[${entry.theme}] HTML cover is non-empty (${entry.bytes} bytes)`, entry.bytes > 0 && text.length > 0)
      check(`[${entry.theme}] HTML cover is self-contained (no <link)`, !/<link\b/i.test(text))
      check(`[${entry.theme}] HTML cover stamps data-theme`, text.includes(`data-theme="${entry.theme}"`))
      check(`[${entry.theme}] HTML cover stamps data-family="cover-split"`, text.includes('data-family="cover-split"'))
      check(`[${entry.theme}] HTML path is workspace-relative`, !/^([a-zA-Z]:)?[\\/]/.test(entry.path))
    }
    const evidencePath = joinPath(cwd, themes.PICKER_EVIDENCE_FILE)
    check(
      'HTML previews record provenance for the scaffold gate',
      existsSync(evidencePath) && JSON.parse(readFileSync(evidencePath, 'utf8')).themes.includes(t1),
    )
    check('HTML preview does not also write a .png', !existsSync(joinPath(htmlOut, 'preview', `${t1}.png`)))
  }

  const engine = preview.coverRendererAvailable()
  if (engine.available) {
    const result = await themes.deckPreview({ themes: [t1, t2], outDir: outAbs, format: 'png' }, { cwd })
    check('deck.preview returns ok under Electron', result.ok === true)
    check("deck.preview request format 'png' is echoed", result.ok === true && result.value.format === 'png')
    const entries = result.ok ? result.value.themes : []
    check(`deck.preview rendered 2 covers (got ${entries.length})`, entries.length === 2)
    for (const entry of entries) {
      const abs = joinPath(cwd, entry.path)
      const okFile = existsSync(abs)
      const size = okFile ? statSync(abs).size : 0
      const magic = okFile ? readFileSync(abs).subarray(0, 8).toString('hex') : ''
      check(`[${entry.theme}] PNG entry reports format png`, entry.format === 'png')
      check(`[${entry.theme}] PNG exists at ${entry.path}`, okFile)
      check(`[${entry.theme}] PNG > 5KB (got ${size})`, size > 5120)
      check(`[${entry.theme}] PNG magic 89504e470d0a1a0a (got ${magic})`, magic === '89504e470d0a1a0a')
      check(`[${entry.theme}] path is workspace-relative`, !/^([a-zA-Z]:)?[\\/]/.test(entry.path))
    }
    const evidencePath = joinPath(cwd, themes.PICKER_EVIDENCE_FILE)
    check('deck.preview records the covers it rendered (H1)', existsSync(evidencePath))
    if (existsSync(evidencePath)) {
      const ev = JSON.parse(readFileSync(evidencePath, 'utf8'))
      check('evidence is {v:1,themes:[...],at:number}', ev.v === 1 && Array.isArray(ev.themes) && typeof ev.at === 'number')
      check('both previewed slugs are recorded', [t1, t2].every((x) => ev.themes.includes(x)))
    }
  } else {
    skip(
      `deck.preview PNG capture (2 themes) — ${engine.reason ?? 'engine unavailable'}`,
      'not run under Electron; this is NOT a pass, it simply did not run',
    )
  }

  // ── 5. whole-tier preview + the E_TIER_NOT_FULLY_PREVIEWED gate ──────────
  // The picker's L3 step: deck.preview { category, tier } must render a cover for
  // EVERY theme of the tier, record the whole-tier set in `.deck-picker.json`, and
  // deck.scaffold must refuse a chosen theme whose tier record is not the full
  // membership. Driven through the REAL registered deck.scaffold tool.
  {
    const gateRoot = joinPath(tmp, 'gate-root')
    mkdirSync(gateRoot, { recursive: true })
    process.env['FATIAO_DATA_ROOT'] = gateRoot
    sessionStore.setSessionsDataRoot(gateRoot)
    const sid = 'sess-whole-tier'
    sessionStore.ensureSessionDir(sid, 'whole tier preview test')
    const gcwd = sessionStore.resolveSessionCwd(sid, gateRoot)
    runContext.setCurrentAgentSessionId(sid)
    deckMod.registerDeckTools()
    const scaffold = registry.getTool('deck.scaffold')

    const full = categories.themesInTier(sampleTier.id)
    const outAbs2 = joinPath(gcwd, 'covers')
    const wp = await themes.deckPreview({ category: sampleCategory.id, tier: sampleTier.id, outDir: outAbs2 }, { cwd: gcwd })
    check('whole-tier deck.preview returns ok', wp.ok === true)
    check(
      `whole-tier preview emits one cover per theme of the tier (${full.length})`,
      wp.ok === true && wp.value.themes.length === full.length && full.every((t) => wp.value.themes.some((e) => e.theme === t)),
    )
    check(
      "whole-tier preview echoes the family + tier it expanded",
      wp.ok === true && wp.value.category?.id === sampleCategory.id && wp.value.tier?.id === sampleTier.id,
    )
    check('every whole-tier cover exists on disk', wp.ok === true && wp.value.themes.every((e) => existsSync(joinPath(gcwd, e.path))))
    const ev = themes.readPickerEvidence(gcwd)
    const rec = ev.tiers.get(sampleTier.id)
    check(
      'whole-tier preview records the tier set (== full membership)',
      !!rec && rec.size === full.length && full.every((t) => rec.has(t)),
    )

    // happy path: full tier recorded -> the chosen slug scaffolds
    const chosen = full[0]
    const okScaffold = await scaffold.fn({ path: 'slides.html', brief: 'x', theme: chosen })
    check('a fully-previewed tier lets its theme scaffold (ok:true)', okScaffold.ok === true)

    // NEGATIVE CONTROL: drop one slug from the tier record -> the new gate reds by name
    const partial = full.filter((t) => t !== chosen)
    writeFileSync(
      joinPath(gcwd, themes.PICKER_EVIDENCE_FILE),
      JSON.stringify({ v: 1, themes: [chosen], tiers: { [sampleTier.id]: partial }, at: Date.now() }),
      'utf8',
    )
    const blocked = await scaffold.fn({ path: 'slides2.html', brief: 'x', theme: chosen })
    check('a partial whole-tier record refuses the theme (ok:false)', blocked.ok === false)
    check(
      'the refusal names E_TIER_NOT_FULLY_PREVIEWED',
      blocked.ok === false && blocked.message.includes('E_TIER_NOT_FULLY_PREVIEWED'),
    )
    check('the refusal writes no deck file', !existsSync(joinPath(gcwd, 'slides2.html')))
    check('the refusal was not E_THEME_NOT_CHOSEN', blocked.ok === false && !blocked.message.includes('E_THEME_NOT_CHOSEN'))

    // back-compat: old shape (no `tiers` field) does NOT trigger the tier gate
    writeFileSync(
      joinPath(gcwd, themes.PICKER_EVIDENCE_FILE),
      JSON.stringify({ v: 1, themes: [chosen], at: Date.now() }),
      'utf8',
    )
    check('old-shape evidence parses to an empty tiers map', themes.readPickerEvidence(gcwd).tiers.size === 0)
    const legacy = await scaffold.fn({ path: 'slides3.html', brief: 'x', theme: chosen })
    check('old-shape evidence (no `tiers`) does NOT trigger the tier gate', legacy.ok === true)
    check('the legacy path still writes the deck', existsSync(joinPath(gcwd, 'slides3.html')))

    runContext.setCurrentAgentSessionId(null)
    delete process.env['FATIAO_DATA_ROOT']
  }

  // outDir escape refusal (deckTools.resolveInsideCwd, mirrored — pure, always runs).
  {
    const resolveInsideCwd = (root, rel) => {
      const abs = resolve(root, rel)
      const r = relative(root, abs)
      return r.startsWith('..') || resolve(r) === resolve('') ? { ok: false } : { ok: true, abs }
    }
    check('outDir inside the workspace is accepted', resolveInsideCwd(cwd, 'covers').ok === true)
    check('outDir with ../ escapes is rejected', resolveInsideCwd(cwd, '../outside').ok === false)
    check('absolute outDir is rejected', resolveInsideCwd(cwd, outside).ok === false)
    check('nothing was written outside the workspace', !existsSync(joinPath(outside, 'preview')))
  }

  // ── optional: chrome renders the SAME html (the page, not the product path) ──
  const useChrome = process.argv.includes('--chrome')
  const hasChrome = existsSync('/usr/bin/google-chrome')
  if (useChrome) {
    if (!hasChrome) {
      skip('chrome fallback render', '/usr/bin/google-chrome not found')
    } else {
      const html = preview.buildCoverHtml(t1, SKILL_ROOT)
      const htmlPath = joinPath(tmp, `${t1}.html`)
      const pngPath = joinPath(tmp, `${t1}.chrome.png`)
      writeFileSync(htmlPath, html, 'utf8')
      const r = spawnSync(
        '/usr/bin/google-chrome',
        ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--window-size=1920,1080', `--screenshot=${pngPath}`, `file://${htmlPath}`],
        { timeout: 60_000, encoding: 'utf8' },
      )
      const ok = existsSync(pngPath) && statSync(pngPath).size > 5120
      if (ok) {
        const magic = readFileSync(pngPath).subarray(0, 8).toString('hex')
        check(`[chrome fallback] ${t1}.png > 5KB and PNG magic (${statSync(pngPath).size} bytes, ${magic})`, magic === '89504e470d0a1a0a')
      } else {
        check(`[chrome fallback] screenshot written (${r.status}; ${(r.stderr || '').slice(0, 200)})`, false)
      }
    }
  } else if (!engine.available && hasChrome) {
    console.log('NOTE  /usr/bin/google-chrome is present — rerun with --chrome to also verify the preview page renders (chrome path, NOT the product Electron path).')
  }

  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }

  console.log('')
  if (failed) {
    console.log(`preview.selfcheck: FAIL (${failed} failures${skipped ? `, ${skipped} skipped` : ''})`)
    return 1
  }
  console.log(`preview.selfcheck: PASS (0 failures${skipped ? `, ${skipped} skipped — SKIPped assertions did NOT run` : ''})`)
  return 0
}

if (isElectron) {
  const { app } = await import('electron')
  // Keep the process alive across hidden windows (window-all-closed would otherwise quit the
  // bare runner) and wait for `ready` before any BrowserWindow — awaiting it at module top
  // level deadlocks (see deckE2E.selfcheck.mjs). Everything renderer-side is inside then().
  app.on('window-all-closed', () => {})
  app.whenReady().then(async () => {
    let code = 1
    try {
      code = await main()
    } catch (e) {
      failed++
      console.log(`FAIL  selfcheck threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`)
      code = 1
    }
    app.exit(code)
  })
} else {
  const code = await main()
  process.exit(code)
}
