#!/usr/bin/env node
/**
 * deck blocks/addPage tools selfcheck — run:
 *   node apps/desktop/src/main/tools/deck/blocksTools.selfcheck.mjs
 *
 * Behavioural, through the real registered tools:
 *   - deck.blocks reads the block catalog and filters by role/tier/tag/keyword
 *   - deck.blocks / deck.addPage FAIL CLOSED when the catalog is unreadable
 *     (never fall back to a hard-coded family list)
 *   - deck.addPage lands a catalog block, stamps data-page/data-family, appends
 *     and inserts+renumbers; an unknown slug is refused and writes nothing
 *   - deck.scaffold returns the skeleton (no sections) with role/kind/hint pages
 *
 * Plain node (registerHooks + .ts), no Electron, no network.
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const DATA = mkdtempSync(joinPath(tmpdir(), 'fatiao-deckblocks-'))
process.env.FATIAO_DATA_ROOT = DATA

const store = await import('../../session/store.ts')
const runContext = await import('../../agent/runContext.ts')
store.setSessionsDataRoot(DATA)
const deckMod = await import('../deckTools.ts')
deckMod.registerDeckTools()
const registry = await import('../registry.ts')
const themes = await import('./themes.ts')
const catalog = await import('./catalog.ts')

const realSkillRoot = catalog.resolveSkillRoot()
const blocksTool = registry.getTool('deck.blocks')
const addPageTool = registry.getTool('deck.addPage')
const scaffoldTool = registry.getTool('deck.scaffold')

let sessionN = 0
function newSession() {
  const sid = `sess-blocks-${++sessionN}`
  store.ensureSessionDir(sid, 'blocks tools test')
  runContext.setCurrentAgentSessionId(sid)
  return { sid, cwd: store.resolveSessionCwd(sid, DATA) }
}

try {
  // ── positive: blocks catalog search ────────────────────────────────────
  {
    const s = newSession()
    const all = await blocksTool.fn({})
    check('deck.blocks returns the catalog', all.ok === true && all.value.catalog > 0)
    check('deck.blocks groups by role', all.ok === true && Array.isArray(all.value.groups) && all.value.groups.some((g) => g.role === 'cover'))
    const cover = await blocksTool.fn({ role: 'cover' })
    check('deck.blocks filters by role', cover.ok === true && cover.value.groups.every((g) => g.role === 'cover') && cover.value.returned >= 2)
    const kw = await blocksTool.fn({ query: 'timeline' })
    check('deck.blocks filters by keyword', kw.ok === true && kw.value.matched >= 1 && kw.value.matched <= all.value.catalog)
    const none = await blocksTool.fn({ query: 'zzz-no-such-block-zzz' })
    check('deck.blocks returns an empty match (not an error) for no hits', none.ok === true && none.value.matched === 0)
    check('deck.blocks compact entries carry slug/role/when/tier', cover.value.groups[0].blocks.every((b) => b.slug && b.role && b.when && b.tier))
    void s
  }

  // ── scaffold writes the skeleton, not pages ────────────────────────────
  let cwd = ''
  {
    const s = newSession()
    cwd = s.cwd
    themes.recordPickerEvidence(s.cwd, ['nord'])
    const sc = await scaffoldTool.fn({ path: 'slides.html', brief: '发条幻灯片骨架自检', theme: 'nord' })
    check('deck.scaffold returns ok', sc.ok === true)
    check('deck.scaffold returns role/kind/hint pages', sc.ok === true && sc.value.pages.every((p) => p.role && p.kind && p.hint))
    check('deck.scaffold returns no families', sc.ok === true && sc.value.pages.every((p) => p.family === ''))
    const html = readFileSync(joinPath(s.cwd, 'slides.html'), 'utf8')
    check('deck.scaffold writes the shell with no pages', !html.includes('<section data-page="') && html.includes('<div class="deck"'))
    check('deck.scaffold points at the catalog', sc.ok === true && typeof sc.value.catalog === 'string' && sc.value.catalog.includes('blocks.index.json'))
    check('deck.scaffold writes no .deck-style.json', !existsSync(joinPath(s.cwd, '.deck-style.json')))
  }

  // ── addPage: append + insert + renumber ────────────────────────────────
  {
    const a = await addPageTool.fn({ path: 'slides.html', slug: 'cover-split' })
    check('deck.addPage appends a catalog block', a.ok === true && a.value.pages[0] === 'cover-split')
    let html = readFileSync(joinPath(cwd, 'slides.html'), 'utf8')
    check('deck.addPage stamps data-family', html.includes('data-family="cover-split"'))
    check('deck.addPage stamps data-page="1"', html.includes('data-page="1"'))
    check('deck.addPage keeps the first page active', /\bclass="[^"]*\bis-active\b/.test(html))

    const bodySlug = a.ok ? (await blocksTool.fn({ role: 'body' })).value.groups[0].blocks[0].slug : 'hero-number'
    const b = await addPageTool.fn({ path: 'slides.html', slug: bodySlug })
    check('deck.addPage appends a second block', b.ok === true && b.value.count === 2)
    const c = await addPageTool.fn({ path: 'slides.html', slug: 'cta-closing', index: 2 })
    check('deck.addPage inserts at a position', c.ok === true && c.value.page === 2 && c.value.count === 3)
    html = readFileSync(joinPath(cwd, 'slides.html'), 'utf8')
    const pages = [...html.matchAll(/data-page="(\d+)"/g)].map((m) => Number(m[1]))
    check('deck.addPage renumbers every page 1..N', JSON.stringify(pages) === JSON.stringify([1, 2, 3]))
    const fams = [...html.matchAll(/data-family="([^"]*)"/g)].map((m) => m[1])
    check('inserted page kept its own family', fams[0] === 'cover-split' && fams[1] === 'cta-closing' && fams[2] === bodySlug)
    check('only page 1 is active', (html.match(/<section[^>]*\bis-active\b/g) ?? []).length === 1)
  }

  // ── addPage fail-closed ────────────────────────────────────────────────
  {
    const unknown = await addPageTool.fn({ path: 'slides.html', slug: 'hand-written-layout' })
    check('deck.addPage refuses an unknown slug', unknown.ok === false && /unknown block/.test(unknown.message))
    check('refused addPage writes nothing', readFileSync(joinPath(cwd, 'slides.html'), 'utf8').includes('data-family="cover-split"'))
    const missing = await addPageTool.fn({ path: 'nope.html', slug: 'cover-split' })
    check('deck.addPage fails on a missing deck file', missing.ok === false)
    const badPath = await addPageTool.fn({ path: '../escape.html', slug: 'cover-split' })
    check('deck.addPage refuses a path outside the workspace', badPath.ok === false)
  }

  // ── both tools fail closed when the catalog is unreadable ──────────────
  {
    const fakeRoot = mkdtempSync(joinPath(tmpdir(), 'fatiao-noindex-'))
    mkdirSync(joinPath(fakeRoot, 'assets'), { recursive: true })
    writeFileSync(joinPath(fakeRoot, 'assets', 'base.css'), ':root{}', 'utf8')
    const prev = process.env['FATIAO_SLIDES_SKILL_ROOT']
    process.env['FATIAO_SLIDES_SKILL_ROOT'] = fakeRoot
    try {
      check('resolveSkillRoot honours the override', catalog.resolveSkillRoot() === fakeRoot)
      check('readBlocksIndex is null without the index', catalog.readBlocksIndex(fakeRoot) === null)
      const b = await blocksTool.fn({ role: 'body' })
      check('deck.blocks FAILS CLOSED without the catalog (no 37 fallback)', b.ok === false && /catalog unreadable/.test(b.message))
      const a = await addPageTool.fn({ path: 'slides.html', slug: 'hero-number' })
      check('deck.addPage FAILS CLOSED without the catalog', a.ok === false && /catalog unreadable/.test(a.message))
    } finally {
      if (prev === undefined) delete process.env['FATIAO_SLIDES_SKILL_ROOT']
      else process.env['FATIAO_SLIDES_SKILL_ROOT'] = prev
      rmSync(fakeRoot, { recursive: true, force: true })
    }
  }
} finally {
  rmSync(DATA, { recursive: true, force: true })
  void realSkillRoot
}

console.log(`blocksTools selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}`)
process.exit(failed ? 1 : 0)
