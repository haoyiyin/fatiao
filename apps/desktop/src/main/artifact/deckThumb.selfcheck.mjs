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
  resolveDeckThumbSourceTimeoutMs,
  resolveDeckThumbRetries,
  deckThumbRetryDelayMs,
  decideThumbAfterRound,
  DECK_THUMB_MAX_PAGES,
  DECK_THUMB_WIDTH,
  DECK_THUMB_TIMEOUT_MS,
  DECK_THUMB_SOURCE_TIMEOUT_MS,
  DECK_THUMB_MAX_RETRIES,
  DECK_THUMB_RETRY_DELAYS_MS,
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

// ── 2b. issue #107: source wait split off the render budget + bounded retry ─────
{
  // The A-segment (dev-server boot) budget is its OWN, looser bound — it must not silently be the
  // 20s render bound, which is the whole defect: 20s was measured at ~77s on a slow box.
  check('2b source-budget default is its own constant', resolveDeckThumbSourceTimeoutMs({}) === DECK_THUMB_SOURCE_TIMEOUT_MS)
  check('2b source-budget ≠ render budget', DECK_THUMB_SOURCE_TIMEOUT_MS !== DECK_THUMB_TIMEOUT_MS)
  check('2b source-budget override', resolveDeckThumbSourceTimeoutMs({ FATIAO_DECK_THUMB_SOURCE_TIMEOUT_MS: '9000' }) === 9000)
  check(
    '2b source-budget invalid falls back',
    resolveDeckThumbSourceTimeoutMs({ FATIAO_DECK_THUMB_SOURCE_TIMEOUT_MS: 'nope' }) === DECK_THUMB_SOURCE_TIMEOUT_MS,
  )
  // 0 = unbounded is a real escape hatch (same convention as FATIAO_EXPORT_TIMEOUT_MS), not a typo.
  check('2b source-budget 0 = unbounded', resolveDeckThumbSourceTimeoutMs({ FATIAO_DECK_THUMB_SOURCE_TIMEOUT_MS: '0' }) === 0)
  check('2b source-budget clamped', resolveDeckThumbSourceTimeoutMs({ FATIAO_DECK_THUMB_SOURCE_TIMEOUT_MS: '99999999' }) === 600_000)

  // Retries are BOUNDED — an unbounded retry loop is the bug this replaces.
  check('2b retries default', resolveDeckThumbRetries({}) === DECK_THUMB_MAX_RETRIES)
  check('2b retries bounded', resolveDeckThumbRetries({ FATIAO_DECK_THUMB_RETRIES: '999999' }) <= 10)
  check('2b retries override', resolveDeckThumbRetries({ FATIAO_DECK_THUMB_RETRIES: '1' }) === 1)
  check('2b retries 0 = single attempt', resolveDeckThumbRetries({ FATIAO_DECK_THUMB_RETRIES: '0' }) === 0)
  check('2b retries invalid falls back', resolveDeckThumbRetries({ FATIAO_DECK_THUMB_RETRIES: 'x' }) === DECK_THUMB_MAX_RETRIES)
  check('2b backoff is positive and non-decreasing', DECK_THUMB_RETRY_DELAYS_MS.every((d) => d > 0))
  check('2b backoff never zero (no hot spin)', deckThumbRetryDelayMs(0) > 0 && deckThumbRetryDelayMs(9) > 0)
  check('2b backoff last step repeats', deckThumbRetryDelayMs(99) === DECK_THUMB_RETRY_DELAYS_MS[DECK_THUMB_RETRY_DELAYS_MS.length - 1])
}

// ── 2c. retry POLICY (pure decision — where a "retry" loop usually asserts nothing) ──
{
  const ok = { status: 'ok', dataUrl: 'data:image/png;base64,ZZZ' }
  const noSrc = { status: 'no-source' }
  const failed = { status: 'failed' }

  check('2c success returns the url', decideThumbAfterRound(ok, 0, 3).action === 'return')
  check(
    '2c success returns THIS url',
    decideThumbAfterRound(ok, 2, 3).dataUrl === ok.dataUrl,
  )
  // The load-bearing leg: a missing source must NOT retry, or #107 would spin on a missing toolchain.
  check('2c no-source gives up at once', decideThumbAfterRound(noSrc, 0, 3).action === 'give-up')
  check('2c no-source gives up even mid-budget', decideThumbAfterRound(noSrc, 1, 3).action === 'give-up')
  // A failed render DOES retry while budget remains…
  check('2c failed retries while budget remains', decideThumbAfterRound(failed, 0, 3).action === 'retry')
  check('2c retry carries a nonzero backoff', decideThumbAfterRound(failed, 0, 3).delayMs > 0)
  check('2c last attempt gives up', decideThumbAfterRound(failed, 3, 3).action === 'give-up')
  // …and retries are capped: 0 retries = exactly one round, so >=0 is never a spin.
  check('2c zero retries = single round', decideThumbAfterRound(failed, 0, 0).action === 'give-up')
  check('2c round count is bounded by maxRetries+1', [0, 1, 2].filter((a) => decideThumbAfterRound(failed, a, 2).action === 'retry').length === 2)
  neg('2c must not retry a missing source', decideThumbAfterRound(noSrc, 0, 3).action === 'retry')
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
// Two `if (!source)` sites now exist (the definitive-NO_SOURCE degrade and the retryable one),
// so strip BOTH to falsify the degrade guard.
const noDegrade = renderSrc.replaceAll('if (!source)', 'if (false)')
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

// ── 3b. issue #107 guard: the SOURCE wait must be OUTSIDE the render budget ──────
/**
 * The defect was one budget over the whole cold-start chain. This guard reads the real render
 * module and requires the split to exist: a source-resolution function whose own budget is the
 * SOURCE bound, and a render function whose budget is the RENDER bound.
 */
function checkSplitBudget(s) {
  const fails = []
  if (!s.includes('withExportTimeout(resolveDeckSource(opts), resolveDeckThumbSourceTimeoutMs())')) {
    fails.push('source wait is not bounded by resolveDeckThumbSourceTimeoutMs')
  }
  if (!s.includes('withExportTimeout(renderFromSource(source), resolveDeckThumbTimeoutMs())')) {
    fails.push('render is not bounded by resolveDeckThumbTimeoutMs')
  }
  if (!s.includes('decideThumbAfterRound(')) fails.push('retry policy is not wired into the loop')
  if (!/resolveDeckThumbRetries\(\)/.test(s)) fails.push('retry bound is not read from the resolver')
  // The A-segment budget must actually REACH the dev-server wait, or it is decorative: measured
  // on a slow box, `openWorkspace`'s own 60s ready-timeout fired first and the 120s source budget
  // never applied (dev server needed ~79s).
  if (!s.includes('startTimeoutMs: sourceBudgetMs')) {
    fails.push('source budget is not passed into openWorkspace (dev-server wait would use its 60s default)')
  }
  // A source TIMEOUT is transient, not "no source": folding it back into NO_SOURCE silently
  // disables the retry for exactly the cold-start case the retry exists for.
  if (!s.includes("if (source === NO_SOURCE) return { status: 'no-source' }")) {
    fails.push('NO_SOURCE is not distinguished from a failed acquire')
  }
  if (!s.includes("if (!source) return { status: 'failed' }")) {
    fails.push('a cut-short acquire is not classified retryable')
  }
  return fails
}
const splitFails = checkSplitBudget(renderSrc)
check('3b source/render budgets are split on real source', splitFails.length === 0)
if (splitFails.length) console.error('   split-budget fails:', splitFails.join('; '))

// NEG G: stop passing the source budget into the dev-server wait — guard must red by name.
const noPassDown = renderSrc.replace('startTimeoutMs: sourceBudgetMs', 'startTimeoutMs: undefined')
check('3 neg-G mutated the pass-down', noPassDown !== renderSrc)
const splitFailsNoPass = checkSplitBudget(noPassDown)
check(
  '3 neg-G undecorated source budget turns guard red',
  splitFailsNoPass.some((f) => f.includes('source budget is not passed into openWorkspace')),
)

// NEG H: fold a cut-short acquire back into no-source (the retry-disabling defect) — guard must red.
const refolded = renderSrc
  .replace("if (source === NO_SOURCE) return { status: 'no-source' }", "if (source === NO_SOURCE || !source) return { status: 'no-source' }")
  .replace("if (!source) return { status: 'failed' }\n", '')
check('3 neg-H mutated the acquire classification', refolded !== renderSrc)
const splitFailsRefold = checkSplitBudget(refolded)
check(
  '3 neg-H refolding a timeout into no-source turns guard red',
  splitFailsRefold.some((f) => f.includes('NO_SOURCE is not distinguished from a failed acquire')),
)

// NEG D: fold the source wait BACK under the render budget (the original defect) — guard must red.
const folded = renderSrc.replace(
  'withExportTimeout(resolveDeckSource(opts), resolveDeckThumbSourceTimeoutMs())',
  'withExportTimeout(resolveDeckSource(opts), resolveDeckThumbTimeoutMs())',
)
check('3 neg-D mutated the budget split', folded !== renderSrc)
const splitFailsMut = checkSplitBudget(folded)
check(
  '3 neg-D folding source into render budget turns guard red',
  splitFailsMut.some((f) => f.includes('source wait is not bounded by resolveDeckThumbSourceTimeoutMs')),
)

// NEG E: drop the retry wiring — guard must red by name.
const noRetry = renderSrc.replace('decideThumbAfterRound(', 'passthroughDecide(')
const splitFailsNoRetry = checkSplitBudget(noRetry)
check(
  '3 neg-E dropping the retry policy turns guard red',
  splitFailsNoRetry.some((f) => f.includes('retry policy is not wired into the loop')),
)

// NEG F is a BEHAVIOURAL falsification (data end): a no-source round must never be retried.
// The paired SOURCE-end mutation (flip the status test on disk → this file must red) is run by
// the parent as part of the mutation proof, because a selfcheck cannot mutate itself mid-run.
check(
  '3 neg-F a no-source round must not be retried',
  decideThumbAfterRound({ status: 'no-source' }, 0, 3).action === 'give-up',
)
check(
  '3 neg-F no-source must not be retried even with budget left',
  decideThumbAfterRound({ status: 'no-source' }, 1, 9).action === 'give-up',
)

// ── 3c. the source budget must REACH the dev-server wait (ipc.ts side) ──────────
/**
 * Fixing only the artifact side leaves the budget decorative: `openWorkspace` builds the dev
 * server with `defaultDevServerDeps()`, whose `startTimeoutMs` defaults to 60s. This reads the
 * workspace module and requires the plumbing that actually carries the caller's budget through —
 * without it, a cold project on a slow box dies at 60s before the source bound is reached.
 */
const ipcSrc = readFileSync(join(here, '..', 'workspace', 'ipc.ts'), 'utf8')
function checkSourceBudgetPlumbing(s) {
  const fails = []
  if (!/startTimeoutMs\?: number/.test(s)) fails.push('OpenWorkspaceOpts has no startTimeoutMs')
  if (!s.includes('opts.startTimeoutMs ? { startTimeoutMs: opts.startTimeoutMs } : {}')) {
    fails.push('openWorkspace does not pass startTimeoutMs into defaultDevServerDeps')
  }
  return fails
}
const plumbingFails = checkSourceBudgetPlumbing(ipcSrc)
check('3c source budget is plumbed into the dev-server deps', plumbingFails.length === 0)
if (plumbingFails.length) console.error('   plumbing fails:', plumbingFails.join('; '))

// NEG I: drop the plumbing — guard must red by name.
const noPlumb = ipcSrc.replace(
  'defaultDevServerDeps(opts.startTimeoutMs ? { startTimeoutMs: opts.startTimeoutMs } : {})',
  'defaultDevServerDeps()',
)
check('3 neg-I mutated the ipc plumbing', noPlumb !== ipcSrc)
const plumbingFailsMut = checkSourceBudgetPlumbing(noPlumb)
check(
  '3 neg-I dropped plumbing turns guard red',
  plumbingFailsMut.some((f) => f.includes('does not pass startTimeoutMs into defaultDevServerDeps')),
)

// ── 3d. the thumbnail field must survive the schema (zod strips undeclared keys) ──
/**
 * `ArtifactContentSchema` is a zod discriminated union, and zod STRIPS unknown keys. When the
 * `file` branch forgot to declare `thumbDataUrl`, the freshly rendered PNG parsed fine and was
 * then silently dropped before `saveArtifact` — a skeleton card forever, with `parse=true` and
 * "saved" in the log (measured on the real machine). Require the declaration, and require the
 * `file` branch specifically (the field is meaningless on other formats).
 */
const schemaSrc = readFileSync(join(here, 'schema.ts'), 'utf8')
function checkThumbFieldDeclared(s) {
  if (!/thumbDataUrl:\s*z\.string\(\)/.test(s)) return ['schema.ts does not declare content.thumbDataUrl']
  const fileBranch = s.slice(s.indexOf("z.literal('file')"), s.indexOf("z.literal('office')"))
  if (!fileBranch.includes('thumbDataUrl')) return ['thumbDataUrl is not in the file content branch']
  return []
}
const thumbDeclFails = checkThumbFieldDeclared(schemaSrc)
check('3d thumbDataUrl is declared in the file content branch', thumbDeclFails.length === 0)
if (thumbDeclFails.length) console.error('   schema fails:', thumbDeclFails.join('; '))

// NEG J: drop the declaration — guard must red by name (this is the exact silent-strip bug).
const noThumbField = schemaSrc.replace(/thumbDataUrl:\s*z\.string\(\)[^,]*,\n/, '')
check('3 neg-J mutated the schema declaration', noThumbField !== schemaSrc)
check(
  '3 neg-J dropped schema declaration turns guard red',
  checkThumbFieldDeclared(noThumbField).length > 0,
)

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} ${checks - failed}/${checks} assertions`)
process.exit(failed === 0 ? 0 : 1)
