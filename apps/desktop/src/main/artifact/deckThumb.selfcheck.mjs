#!/usr/bin/env node
/**
 * deckThumb.selfcheck.mjs — slides-project chat-card title + stacked thumbnail.
 *
 * Run:
 *   node --import tsx apps/desktop/src/main/artifact/deckThumb.selfcheck.mjs
 *
 * Covers, with a paired NEGATIVE CONTROL for each guard:
 *  - project-entry detection / title fallback (pure, injected fs),
 *  - composite layout + HTML (pure),
 *  - SOURCE guards proving the project criterion is real (not always-true) and that the
 *    render wrapper degrades to null on every failure path (thumbnail must never fail an import).
 *
 * The negative controls mutate the real source string and assert the SAME guard goes red, so a
 * future edit that weakens either rule turns this file red.
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const {
  isSlidesProjectEntry,
  deckCardTitle,
  slideDisplayTitle,
  parseSlideMetaTitle,
  deckThumbLayout,
  buildDeckThumbCompositeHtml,
  resolveDeckThumbTimeoutMs,
  DECK_THUMB_MAX_PAGES,
  DECK_THUMB_WIDTH,
  DECK_THUMB_TIMEOUT_MS,
} = await import('./deckThumb.ts')

let checks = 0
let failed = 0
function check(label, cond) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}
function neg(label, wrong) {
  check(`NEG ${label}`, wrong === false || wrong === undefined)
}

// ── injected fs oracle ──────────────────────────────────────────────────────
const CFG = '/proj/open-slide.config.ts'
const mkFs = (files, dirs) => ({
  exists: (p) => files.has(p) || dirs.has(p),
  isDir: (p) => dirs.has(p),
})

// ── 1. project-entry detection + title ──────────────────────────────────────
{
  const fs = mkFs(new Set([CFG, '/proj/slides/x/index.tsx']), new Set(['/proj', '/proj/slides', '/proj/slides/x']))
  const entry = '/proj/slides/x/index.tsx'
  check('1 entry detected as project', isSlidesProjectEntry(entry, fs.exists, fs.isDir) === '/proj')
  check('1 title = project folder name', deckCardTitle(entry, fs.exists, fs.isDir) === 'proj')
  neg('1 non-project path is not a project', isSlidesProjectEntry('/proj/notes.md', fs.exists, fs.isDir) === '/proj')
}
{
  // Windows separators + drive letter.
  const fs = mkFs(new Set(['C:/work/wangba-deck/open-slide.config.ts']), new Set(['C:/work/wangba-deck', 'C:/work/wangba-deck/slides']))
  check(
    '1 windows entry title = wangba-deck',
    deckCardTitle('C:\\work\\wangba-deck\\slides\\inv\\index.tsx', fs.exists, fs.isDir) === 'wangba-deck',
  )
}
{
  // config file missing → fall back to basename (never guess).
  const fs = mkFs(new Set(['/proj/slides/x/index.tsx']), new Set(['/proj', '/proj/slides', '/proj/slides/x']))
  check('1 missing config → basename', deckCardTitle('/proj/slides/x/index.tsx', fs.exists, fs.isDir) === 'index.tsx')
  check('1 missing config → not a project', isSlidesProjectEntry('/proj/slides/x/index.tsx', fs.exists, fs.isDir) === null)
}
{
  // `slides` exists as a FILE, not a directory → not a project.
  const fs = mkFs(new Set(['/proj/open-slide.config.ts', '/proj/slides']), new Set(['/proj']))
  check('1 slides-not-a-dir → basename', deckCardTitle('/proj/slides/x/index.tsx', fs.exists, fs.isDir) === 'index.tsx')
}
{
  // Wrong depth / wrong basename.
  const fs = mkFs(new Set([CFG]), new Set(['/proj', '/proj/slides']))
  check('1 non-index basename → null', isSlidesProjectEntry('/proj/slides/x/main.tsx', fs.exists, fs.isDir) === null)
  check('1 shallow path → null', isSlidesProjectEntry('/proj/index.tsx', fs.exists, fs.isDir) === null)
}
{
  // Baseline: an unrelated file keeps its full basename (extension included).
  const fs = mkFs(new Set(), new Set())
  check('1 plain file title unchanged', deckCardTitle('/a/b/notes.md', fs.exists, fs.isDir) === 'notes.md')
  check('1 plain tsx outside project unchanged', deckCardTitle('/a/b/index.tsx', fs.exists, fs.isDir) === 'index.tsx')
}

// ── 1b. A2 meta.title (injected reader + real temp file) ─────────────────────
{
  check(
    '1b parse typed meta.title 咖啡店',
    parseSlideMetaTitle("export const meta: SlideMeta = {\n  title: '咖啡店',\n};\n") === '咖啡店',
  )
  check(
    '1b parse double-quoted title',
    parseSlideMetaTitle('export const meta = { title: "Coffee Shop" }') === 'Coffee Shop',
  )
  check('1b parse missing meta → null', parseSlideMetaTitle('export default []\n') === null)
  check('1b parse empty title → null', parseSlideMetaTitle("export const meta = { title: '' }") === null)
  check('1b parse does not eval', parseSlideMetaTitle('export const meta = { title: NAME }') === null)
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'ft-deck-title-'))
  try {
    const root = join(tmp, 'coffee-shop')
    const slideDir = join(root, 'slides', 'coffee')
    mkdirSync(slideDir, { recursive: true })
    writeFileSync(join(root, 'open-slide.config.ts'), 'export default {}\n')
    const entry = join(slideDir, 'index.tsx')
    writeFileSync(
      entry,
      "export const meta: SlideMeta = {\n  title: '咖啡店',\n  createdAt: '2026-01-01T00:00:00.000Z',\n};\nexport default []\n",
    )
    const exists = (p) => existsSync(p)
    const isDir = (p) => {
      try {
        return statSync(p).isDirectory()
      } catch {
        return false
      }
    }
    check('1b temp file meta.title = 咖啡店', deckCardTitle(entry, exists, isDir) === '咖啡店')
    check(
      '1b slideDisplayTitle same',
      slideDisplayTitle(entry, root) === '咖啡店',
    )
    writeFileSync(entry, 'export default []\n')
    check('1b missing meta → project folder name', deckCardTitle(entry, exists, isDir) === 'coffee-shop')
    const other = join(slideDir, 'other.tsx')
    writeFileSync(other, "export const meta = { title: '咖啡店' }\n")
    check('1b non-entry tsx → basename with extension', deckCardTitle(other, exists, isDir) === 'other.tsx')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 2. layout + composite (pure) ────────────────────────────────────────────
{
  const l3 = deckThumbLayout(3)
  check('2 layout clamps to max pages', deckThumbLayout(99).items.length === DECK_THUMB_MAX_PAGES)
  check('2 zero pages → empty', deckThumbLayout(0).items.length === 0)
  check('2 three pages → three items', l3.items.length === 3)
  check('2 front page has highest z', l3.items[0].z > l3.items[1].z && l3.items[1].z > l3.items[2].z)
  check('2 back pages peek up-right', l3.items[2].x > l3.items[0].x && l3.items[2].y < l3.items[0].y)
  check('2 width honors override', deckThumbLayout(3, { width: 320 }).width === 320)
  check('2 default width', l3.width === DECK_THUMB_WIDTH)
  check('2 items fit inside canvas', l3.items.every((i) => i.x + i.w <= l3.width && i.y + i.h <= l3.height))
}
{
  const layout = deckThumbLayout(3)
  const urls = ['data:image/png;base64,AAA', 'data:image/png;base64,BBB', 'data:image/png;base64,CCC']
  const html = buildDeckThumbCompositeHtml(urls, layout)
  const imgCount = (html.match(/<img\b/g) || []).length
  check('2 composite has one img per page', imgCount === 3)
  check('2 composite embeds the data urls', html.includes('data:image/png;base64,AAA') && html.includes('data:image/png;base64,CCC'))
  check('2 composite canvas size matches layout', html.includes(`${layout.width}px`) && html.includes(`${layout.height}px`))
  neg('2 composite must not invent images', imgCount === 4)
  check('2 fewer urls → fewer imgs', (buildDeckThumbCompositeHtml(urls.slice(0, 2), layout).match(/<img\b/g) || []).length === 2)
  check('2 empty urls → empty html', buildDeckThumbCompositeHtml([], layout) === '')
  check('2 non-data urls filtered out', buildDeckThumbCompositeHtml(['http://x/a.png'], layout) === '')
  check('2 shadow + rounded corners present', /box-shadow/.test(html) && /border-radius/.test(html))
}
{
  check('2 timeout default', resolveDeckThumbTimeoutMs({}) === DECK_THUMB_TIMEOUT_MS)
  check('2 timeout override', resolveDeckThumbTimeoutMs({ FATIAO_DECK_THUMB_TIMEOUT_MS: '5000' }) === 5000)
  check('2 timeout invalid falls back', resolveDeckThumbTimeoutMs({ FATIAO_DECK_THUMB_TIMEOUT_MS: 'nope' }) === DECK_THUMB_TIMEOUT_MS)
}

// ── 3. source guards (+ negative controls) ──────────────────────────────────
const pureSrc = readFileSync(join(here, 'deckThumb.ts'), 'utf8')
const renderSrc = readFileSync(join(here, 'deckThumbRender.ts'), 'utf8')

/** Project criterion must actually test the entry shape + config file + slides dir. */
function checkCriterion(s) {
  const fails = []
  if (!s.includes("parts[parts.length - 1] !== 'index.tsx'")) fails.push('entry basename check missing')
  if (!s.includes("parts[parts.length - 3] !== PROJECT_SLIDES_DIR")) fails.push('slides/<id> depth check missing')
  if (!s.includes('exists(cfg)')) fails.push('open-slide.config.ts existence check missing')
  if (!s.includes('isDir(slides)')) fails.push('slides/ directory check missing')
  return fails
}
/** A2: slides-project titles must go through meta.title, not folder name only. */
function checkMetaTitle(s) {
  const fails = []
  if (!s.includes('export function parseSlideMetaTitle')) fails.push('parseSlideMetaTitle missing')
  if (!s.includes('export function slideDisplayTitle')) fails.push('slideDisplayTitle missing')
  if (!s.includes('slideDisplayTitle(absPath, root, readFile)')) fails.push('deckCardTitle does not call slideDisplayTitle')
  return fails
}
/** Render wrapper must degrade to null on every failure path and stay time-bounded. */
function checkDegrade(s) {
  const fails = []
  if (!s.includes('withExportTimeout')) fails.push('render is not time-bounded')
  if (!/if \(!source\)/.test(s)) fails.push('missing no-render-source degrade')
  if (!/if \(!model \|\| model\.slides\.length === 0\)/.test(s)) fails.push('missing empty-model degrade')
  if (!/captured\.pngs\.length === 0/.test(s)) fails.push('missing no-pages degrade')
  if (!s.includes('DECK_THUMB_MAX_BYTES')) fails.push('missing oversized-png guard')
  if (!/catch\s*\(err\)\s*\{[\s\S]*?return null/.test(s)) fails.push('missing catch → null degrade')
  return fails
}

const critFails = checkCriterion(pureSrc)
check('3 project criterion guards pass on real source', critFails.length === 0)
if (critFails.length) console.error('   criterion fails:', critFails.join('; '))

const metaFails = checkMetaTitle(pureSrc)
check('3 meta.title path guards pass on real source', metaFails.length === 0)
if (metaFails.length) console.error('   meta.title fails:', metaFails.join('; '))

const degFails = checkDegrade(renderSrc)
check('3 degrade guards pass on real source', degFails.length === 0)
if (degFails.length) console.error('   degrade fails:', degFails.join('; '))

// NEG A2: drop the meta.title call so titles fall back to folder name only — guard must red.
const noMeta = pureSrc.replace(
  'return root ? slideDisplayTitle(absPath, root, readFile) : basename(absPath)',
  'return root ? basename(root) : basename(absPath)',
)
check('3 neg-A2 mutated the meta.title source', noMeta !== pureSrc)
const metaFailsMut = checkMetaTitle(noMeta)
check(
  '3 neg-A2 folder-only title turns guard red',
  metaFailsMut.some((f) => f.includes('deckCardTitle does not call slideDisplayTitle')),
)

// NEG A: "工程判定永真" — force the basename check true; the guard must red by name.
const alwaysTrue = pureSrc.replace(
  "if (parts[parts.length - 1] !== 'index.tsx') return null",
  "if (false) return null",
)
check('3 neg-A mutated the criterion source', alwaysTrue !== pureSrc)
const critFailsMut = checkCriterion(alwaysTrue)
check(
  '3 neg-A always-true criterion turns guard red',
  critFailsMut.some((f) => f.includes('entry basename check missing')),
)

// NEG B: delete the degrade branch (drop the no-source check) — guard must red by name.
const noDegrade = renderSrc.replace('if (!source) {', 'if (false) {')
check('3 neg-B mutated the render source', noDegrade !== renderSrc)
const degFailsMut = checkDegrade(noDegrade)
check(
  '3 neg-B removed degrade turns guard red',
  degFailsMut.some((f) => f.includes('missing no-render-source degrade')),
)

// NEG C: drop the timeout bound — guard must red by name.
const noBound = renderSrc.replaceAll('withExportTimeout', 'passthroughExportTimeout')
const degFailsNoBound = checkDegrade(noBound)
check(
  '3 neg-C unbounded render turns guard red',
  degFailsNoBound.some((f) => f.includes('render is not time-bounded')),
)

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} ${checks - failed}/${checks} assertions`)
process.exit(failed === 0 ? 0 : 1)
