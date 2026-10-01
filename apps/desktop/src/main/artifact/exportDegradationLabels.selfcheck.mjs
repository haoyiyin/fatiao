/**
 * Run: node --import tsx apps/desktop/src/main/artifact/exportDegradationLabels.selfcheck.mjs
 *
 * P0-B4: export is fail-open, but a degraded result must be VISIBLE and COUNTABLE (not a bare
 * console.warn). Pins:
 *   - the sink merges by kind and counts correctly; a clean path yields `degradations: []`;
 *   - concurrent exports do NOT share a tally (AsyncLocalStorage, not a module global);
 *   - `recordDegradation` outside any export scope is a harmless no-op (no leak into the next one);
 *   - a REAL failure (deck → pptx whose media sidecar is missing) is counted as `media`, and the
 *     export still SUCCEEDS;
 *   - every real degrade site records the right kind (source pins) and the renderer only LABELS it.
 */
import { readFileSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const ef = await jiti.import('./exportFormats.ts')
const ex = await jiti.import('./export.ts')

let n = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  n++
  console.log('PASS:', label)
}

// ── (1) the sink: merges by kind, counts, and emits a deterministic order ───

{
  const { result, degradations } = await ef.collectDegradations(async () => {
    ef.recordDegradation('fonts')
    ef.recordDegradation('fonts')
    ef.recordDegradation('media')
    ef.recordDegradation('raster')
    ef.recordDegradation('engine', 3)
    return 'ok'
  })
  assert(result === 'ok', 'collectDegradations returns the wrapped result')
  const want = [
    { kind: 'fonts', count: 2 },
    { kind: 'media', count: 1 },
    { kind: 'raster', count: 1 },
    { kind: 'engine', count: 3 },
  ]
  assert(JSON.stringify(degradations) === JSON.stringify(want), `same kinds merge with counts (got ${JSON.stringify(degradations)})`)
}

// clean path → empty tally
{
  const clean = await ef.collectDegradations(async () => 'clean')
  assert(Array.isArray(clean.degradations) && clean.degradations.length === 0, `a clean path yields no degradations (got ${JSON.stringify(clean.degradations)})`)
}

// non-positive counts are ignored (defensive: a "0 dropped images" record must not create an entry)
{
  const { degradations } = await ef.collectDegradations(async () => {
    ef.recordDegradation('media', 0)
    ef.recordDegradation('media', -3)
    return null
  })
  assert(degradations.length === 0, 'a zero/negative count records nothing')
}

// ── (2) outside any scope: no-op, and no leak into the next scope ───────────

{
  ef.recordDegradation('fonts') // must not throw and must not be remembered
  const after = await ef.collectDegradations(async () => 'x')
  assert(after.degradations.length === 0, 'recordDegradation outside an export is a no-op (no global leak)')
}

// ── (3) concurrent sinks stay isolated (AsyncLocalStorage, not a module global) ──

{
  const [a, b] = await Promise.all([
    ef.collectDegradations(async () => {
      ef.recordDegradation('fonts')
      await new Promise((r) => setTimeout(r, 20))
      return 'a'
    }),
    ef.collectDegradations(async () => {
      ef.recordDegradation('media')
      await new Promise((r) => setTimeout(r, 10))
      ef.recordDegradation('media')
      return 'b'
    }),
  ])
  assert(JSON.stringify(a.degradations) === '[{"kind":"fonts","count":1}]', `scope A sees only its own kind (got ${JSON.stringify(a.degradations)})`)
  assert(JSON.stringify(b.degradations) === '[{"kind":"media","count":2}]', `scope B sees only its own kind/count (got ${JSON.stringify(b.degradations)})`)
}

// ── (4) REAL fixture: deck → pptx with an unresolvable media ref ────────────

{
  // A dataRoot with no sidecars: every ref is "existsSync === false" → readMediaFile returns null.
  process.env.FATIAO_DATA_ROOT = mkdtempSync(join(tmpdir(), 'fatiao-degradation-'))
  const REF1 = 'a'.repeat(40) + '.png'
  const REF2 = 'b'.repeat(40) + '.png'
  const deckDoc = (refs) => ({
    id: 'art_degradation_check',
    sessionId: 'sess',
    format: 'deck',
    title: 'Deck',
    status: 'draft',
    createdAt: 0,
    updatedAt: 0,
    content: {
      format: 'deck',
      deck: {
        version: 1,
        width: 1280,
        height: 720,
        slides: refs.map((r) => ({
          bg: '#ffffff',
          fg: '#000000',
          blocks: [{ kind: 'image', x: 5, y: 5, w: 40, h: 40, lines: [], mediaRef: r, alt: 'pic' }],
        })),
      },
    },
  })

  const one = await ex.exportArtifactFile(deckDoc([REF1]), { binary: true, ext: 'pptx' })
  assert(one.ext === 'pptx' && one.buffer.length > 500, `the export still SUCCEEDED with a missing image (fail-open, ${one.buffer.length} bytes)`)
  assert(JSON.stringify(one.degradations) === '[{"kind":"media","count":1}]', `one unresolvable ref → media×1 (got ${JSON.stringify(one.degradations)})`)

  const two = await ex.exportArtifactFile(deckDoc([REF1, REF2]), { binary: true, ext: 'pptx' })
  assert(two.buffer.length > 500, 'the two-image export also succeeded')
  assert(JSON.stringify(two.degradations) === '[{"kind":"media","count":2}]', `two unresolvable refs merge into media×2 (got ${JSON.stringify(two.degradations)})`)
}

// ── (5) a clean real export carries an empty tally ──────────────────────────

{
  const clean = await ex.exportArtifactFile(
    {
      id: 'art_clean_export',
      sessionId: 'sess',
      format: 'document',
      title: 't',
      status: 'draft',
      createdAt: 0,
      updatedAt: 0,
      content: { format: 'document', markdown: '# hi' },
    },
    { binary: true, ext: 'md' },
  )
  assert(clean.buffer.toString('utf8') === '# hi', 'the clean export produced its bytes')
  assert(Array.isArray(clean.degradations) && clean.degradations.length === 0, `a clean real export yields degradations: [] (got ${JSON.stringify(clean.degradations)})`)
}

// ── (6) wiring pins: every real degrade site is classed, the renderer only labels ──

{
  const exportSrc = readFileSync(join(here, 'export.ts'), 'utf8')
  const genSrc = readFileSync(join(here, 'pdf/generate.ts'), 'utf8')
  const fmtSrc = readFileSync(join(here, 'exportFormats.ts'), 'utf8')
  const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  const shellSrc = readFileSync(join(here, '../../renderer/src/output/editors/ArtifactEditorShell.tsx'), 'utf8')
  const countOf = (src, kind) => (src.match(new RegExp(`recordDegradation\\('${kind}'`, 'g')) ?? []).length

  assert(/degradations: Degradation\[\]/.test(exportSrc), 'ExportResult declares the tally')
  assert(countOf(exportSrc, 'fonts') >= 1, `export.ts labels a font-inlining failure (fonts, got ${countOf(exportSrc, 'fonts')})`)
  assert(countOf(exportSrc, 'media') >= 2, `export.ts labels media-read failures (media, got ${countOf(exportSrc, 'media')})`)

  assert(countOf(genSrc, 'raster') >= 2, `pdf/generate.ts labels the raster→vector fallback (raster, got ${countOf(genSrc, 'raster')})`)

  assert(countOf(fmtSrc, 'fonts') >= 2, `exportFormats.ts labels webfont + subset failures (fonts, got ${countOf(fmtSrc, 'fonts')})`)
  assert(countOf(fmtSrc, 'engine') >= 2, `exportFormats.ts labels measure + capture fallbacks (engine, got ${countOf(fmtSrc, 'engine')})`)
  assert(/recordDegradation\('media', warnings\.length\)/.test(fmtSrc), 'exportFormats.ts counts dropped images (media, warnings.length)')

  assert(/degradations: result\.degradations \?\? \[\]/.test(ipcSrc), 'ipc.ts forwards the tally to the renderer payload')
  assert(/degradations: Array\.isArray\(value\?\.degradations\)/.test(shellSrc), 'the renderer reads the tally from the payload')
  assert(/exportState\.degradations\.length > 0 && \(\s*<Text type="warning"/.test(shellSrc), 'the renderer renders it as a WARNING label (not an error)')
}

console.log(`\n${n} assertions passed`)
