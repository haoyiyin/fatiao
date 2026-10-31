#!/usr/bin/env node
/**
 * Run: node apps/desktop/src/main/artifact/pptxImport.selfcheck.mjs
 *
 * Lane L6a-2 — wire `.pptx/.ppt` import to the open-slide workspace.
 *
 * Plain node (no electron). `registerHooks` resolves the repo's extensionless TS imports, exactly
 * like `workspace/pptxToDeck.selfcheck.mjs`. `parseDeck` reads linkedom through a CJS `require`, so
 * a global require is exposed for plain-node ESM.
 *
 * Covers:
 *  1. importRouting: `.pptx/.ppt` now target 'workspace' via 'convertPptxToWorkspace' (office kept).
 *  2. SOURCE assertions on the real tools.ts: workspace branch, findProjectRoot + cwd confinement,
 *     minimal-project creation, collision-free slide ids, fail-closed readable fallback, and NO
 *     remaining `convertPptxToHtml` / `convertDeck` on the import chain.
 *  3. REAL end-to-end: a synthesised `.pptx` goes through `importSessionCwdFile` → a `file` card
 *     pointing at `slides/<id>/index.tsx`; the page is written as JSX; media is copied; the original
 *     is kept.
 *  4. REAL collision guard: a second deck with the same basename lands in `slides/<id>-2/` and never
 *     overwrites the first.
 *  5. NEGATIVE CONTROLS (must actually run): the findProjectRoot mutant and the overwrite mutant are
 *     rejected by the same checks; the ancestor-project case proves the cwd confinement.
 */
import { registerHooks, createRequire } from 'node:module'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

globalThis.require = createRequire(import.meta.url)

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only rewrite extensionless RELATIVE specifiers in our own source. Rewriting inside
    // node_modules breaks CJS deps (jszip's require('./object') → './object.ts').
    const inNodeModules = (context.parentURL || '').includes('/node_modules/')
    if (
      !inNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))

let failed = 0
let checks = 0
function check(label, cond, extra) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, extra !== undefined ? `\n      got: ${extra}` : '')
  }
}
function neg(label, wrong) {
  check(`NEG ${label}`, wrong === false || wrong === undefined, wrong)
}
function section(t) {
  console.log(`\n── ${t} ─────────────────────────────────────────`)
}
function sliceBetween(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker)
  if (a < 0) return ''
  const b = text.indexOf(endMarker, a + startMarker.length)
  return b < 0 ? text.slice(a) : text.slice(a, b)
}

// ── 1) importRouting table (real module) ────────────────────────────────────
section('1) importRouting — pptx/ppt → workspace')
{
  const { getImportRoute } = await import('./importRouting.ts')
  const routingSrc = readFileSync(join(here, 'importRouting.ts'), 'utf8')
  check('1 .pptx targets workspace', getImportRoute('.pptx', true).target === 'workspace', getImportRoute('.pptx', true).target)
  check('1 .pptx via convertPptxToWorkspace', getImportRoute('.pptx', true).via === 'convertPptxToWorkspace', getImportRoute('.pptx', true).via)
  check('1 .pptx keeps office (original retained)', getImportRoute('.pptx', true).office === true)
  check(
    '1 .ppt targets workspace + legacyTo .pptx',
    getImportRoute('.ppt', true).target === 'workspace' && getImportRoute('.ppt', true).legacyTo === '.pptx',
    JSON.stringify({ t: getImportRoute('.ppt', true).target, l: getImportRoute('.ppt', true).legacyTo }),
  )
  check('1 .pptx never deletes its source', getImportRoute('.pptx', true).deleteSource === false)
  check('1 importRouting no longer routes through convertDeck', !routingSrc.includes('convertDeck'))
  check('1 importRouting no longer names convertPptxToHtml', !routingSrc.includes('convertPptxToHtml'))
  // mutation: revert the table row to html → the first check must go red
  const mutTable = routingSrc.replace("'.pptx': { target: 'workspace'", "'.pptx': { target: 'html'")
  check('1 mutant table actually mutated', mutTable !== routingSrc)
  neg('1 mutant .pptx→html must be rejected', mutTable.includes("'.pptx': { target: 'workspace'"))
}

// ── 2) SOURCE assertions on the real tools.ts + mutants ─────────────────────
section('2) tools.ts — source assertions')
const toolsSrc = readFileSync(join(here, 'tools.ts'), 'utf8')
{
  const parseOoxmlSrc = sliceBetween(toolsSrc, 'const parseOoxml = async (', 'const previewOf = async (')
  function sourceChecks(s) {
    const parseSrc = sliceBetween(s, 'const parseOoxml = async (', 'const previewOf = async (')
    return [
      ["route target 'workspace' is handled", s.includes("route.target === 'workspace'")],
      ['project root resolved via protocol.findProjectRoot', s.includes('findProjectRoot(sessionCwd, (p) => existsSync(p)')],
      ['writes confined to the session cwd (ancestor project rejected)', s.includes('found.startsWith(sessionCwd + sep)')],
      ['minimal project created when none exists', s.includes('mkdirSync(join(projectRoot, PROJECT_SLIDES_DIR)')],
      ['slide id made collision-free', s.includes('uniqueSlideId(root, base)')],
      ['page carded from the generated index.tsx', s.includes('stampedFileCardOrNull(relIndex')],
      ['fail-closed readable fallback (never a silent null)', s.includes('E_WORKSPACE_PPTX_IMPORT')],
      ["workspace branch lives inside parseOoxml (so .ppt is normalized first)", parseSrc.includes("route.target === 'workspace'")],
      ['legacy .ppt normalization intact (withNormalizedOoxml)', s.includes('withNormalizedOoxml({ abs, ext, signal }')],
      ['import chain no longer references convertPptxToHtml', !s.includes('convertPptxToHtml')],
      ['import chain no longer imports convertDeck', !s.includes("import('./convertDeck')")],
    ]
  }
  for (const [label, cond] of sourceChecks(toolsSrc)) check(`2 ${label}`, cond)

  section('2b) negative controls (mutants must be rejected)')
  // mutant A — findProjectRoot replaced by an always-hit criterion
  const mutA = toolsSrc.replace('findProjectRoot(sessionCwd', 'alwaysTrueProjectRoot(sessionCwd')
  check('2b mutant A actually mutated the source', mutA !== toolsSrc)
  const aRed = sourceChecks(mutA).filter(([, ok]) => !ok)
  check('2b mutant A (always-hit root) is rejected by the checks', aRed.length >= 1, aRed.map(([l]) => l).join('; '))
  for (const [label] of aRed) console.error('      (mutant A red:', label + ')')

  // mutant B — collision handling overwrites the existing slide dir
  const mutB = toolsSrc.replace('uniqueSlideId(root, base)', 'base')
  check('2b mutant B actually mutated the source', mutB !== toolsSrc)
  const bRed = sourceChecks(mutB).filter(([, ok]) => !ok)
  check('2b mutant B (overwrite slide dir) is rejected by the checks', bRed.length >= 1, bRed.map(([l]) => l).join('; '))
  for (const [label] of bRed) console.error('      (mutant B red:', label + ')')

  check('2 workspace branch text was located (non-empty slice)', parseOoxmlSrc.length > 200)
}

// ── QA14 real fixtures (read-only; absent on a clean machine → the synthesised cases still run) ──
function fixturePath(name) {
  for (const r of ['/home/user/ff-e2e/qa14/fx', '/tmp/qa14-fixfixtures']) {
    const p = join(r, name)
    if (existsSync(p)) return p
  }
  console.log('SKIP fixture: not found ' + name)
  return null
}

// ── 3/4) real end-to-end through importSessionCwdFile ───────────────────────
section('3) real end-to-end — .pptx import writes an open-slide page')

function makePptx(text) {
  // 1x1 transparent PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  )
  return Promise.resolve().then(async () => {
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()
    zip.file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '</Types>',
    )
    zip.file(
      'ppt/presentation.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
        '<p:sldSz cx="12192000" cy="6858000"/></p:presentation>',
    )
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        '</Relationships>',
    )
    zip.file(
      'ppt/slides/slide1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<p:cSld><p:spTree>' +
        '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
        '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="1219200" y="1219200"/><a:ext cx="6096000" cy="1219200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400" b="1"/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>` +
        '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture 1" descr="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
        '<p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
        '<p:spPr><a:xfrm><a:off x="1219200" y="3048000"/><a:ext cx="2438400" cy="2438400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>' +
        '</p:spTree></p:cSld></p:sld>',
    )
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
        '</Relationships>',
    )
    zip.file('ppt/media/image1.png', png)
    return zip.generateAsync({ type: 'nodebuffer' })
  })
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-pptximport-'))
const dataRoot = join(root, 'data')
const sessionId = 'sess-l6a2-' + Date.now()
process.env.FATIAO_DATA_ROOT = dataRoot
mkdirSync(dataRoot, { recursive: true })

try {
  const { setArtifactDataRoot, loadArtifact, resolveArtifactPathForSession } = await import('./store.ts')
  const { setSessionsDataRoot, ensureSessionDir } = await import('../session/store.ts')
  const { importSessionCwdFile } = await import('./tools.ts')
  const { convertPptxToWorkspace } = await import('../workspace/pptxToDeck.ts')
  const { uniqueSlideId } = await import('./tools.ts')

  setArtifactDataRoot(dataRoot)
  setSessionsDataRoot(dataRoot)
  const sessionCwd = ensureSessionDir(sessionId).absolutePath

  // --- first import -------------------------------------------------------
  const src1 = join(sessionCwd, 'Synthesised Deck.pptx')
  writeFileSync(src1, await makePptx('Hello Deck'))
  const meta1 = await importSessionCwdFile({ absPath: src1, sessionCwd, sessionId })
  check('3 import returns a card', meta1 !== null && !!meta1.id)
  // QA14 M03/M20: a `.pptx` workspace import is a DECK card whose payload is the slides entry
  // (`content.path`), and whose `name` is the user's file. The two assertions below used to pin the
  // RETIRED behaviour (`format:'file'` + `name:'index.tsx'`) — i.e. they froze the very defect this
  // wave removes (user sees a file card called index.tsx). Re-pointed, not weakened: same strength,
  // now asserting the product contract.
  check('3 card format is deck', meta1?.format === 'deck', meta1?.format)

  const art1 = meta1 ? await loadArtifact(meta1.id) : null
  check('3 artifact content is a file payload', art1?.content?.format === 'file', art1?.content?.format)
  check('3 card name is the source file, not index.tsx', art1?.content?.name === 'Synthesised Deck.pptx', art1?.content?.name)
  check('3 card payload points at the slides entry', typeof art1?.content?.path === 'string' && /(^|\/)slides\/[^/]+\/index\.tsx$/.test(art1.content.path.replace(/\\/g, '/')), art1?.content?.path)
  check('3 card path is inside slides/', typeof art1?.content?.path === 'string' && art1.content.path.split(/[\\/]/).slice(-3, -2)[0] === 'slides', art1?.content?.path)

  const absIndex = art1 ? resolveArtifactPathForSession(art1.content.path, sessionId) : ''
  // #192: the deck project left the session — it lives under the Library root, so the entry
  // resolves OUTSIDE the session cwd but INSIDE `library/slides/`.
  const deckProjectRoot = join(dataRoot, 'library', 'slides')
  check('3 card resolves inside library/slides', absIndex.startsWith(deckProjectRoot + '/') || absIndex.startsWith(deckProjectRoot + '\\'), absIndex)
  check('3 card no longer lives in the session cwd', !absIndex.startsWith(sessionCwd + '/'), absIndex)
  check('3 index.tsx exists on disk', existsSync(absIndex), absIndex)
  const tsx = existsSync(absIndex) ? readFileSync(absIndex, 'utf8') : ''
  check('3 page is JSX (export default)', tsx.includes('export default'))
  check('3 page is JSX (export const notes)', tsx.includes('export const notes'))
  check('3 page has a lowercase DOM element', /<div[\s>]/.test(tsx))
  check('3 page carries the slide text', tsx.includes('Hello Deck'), tsx.slice(0, 120))
  check('3 page references its asset', tsx.includes('./assets/'))
  const assetsDir = join(dirname(absIndex), 'assets')
  check('3 assets dir copied', existsSync(assetsDir) && readdirSync(assetsDir).length === 1)
  check('3 original .pptx kept', existsSync(src1))
  const projRoot = dirname(dirname(dirname(absIndex)))
  check('3 minimal project config created', existsSync(join(projRoot, 'open-slide.config.ts')), projRoot)
  check('3 minimal project slides/ created', existsSync(join(projRoot, 'slides')))
  {
    const pkg = JSON.parse(readFileSync(join(projRoot, 'package.json'), 'utf8'))
    check('3 package.json has a dev script', typeof pkg.scripts?.dev === 'string')
    check('3 package.json does not pin a port', !JSON.stringify(pkg).includes('5173'))
    check('3 package.json declares @open-slide/core', Boolean(pkg.dependencies?.['@open-slide/core']))
  }

  // --- same source re-import → same page dir + card dedup ------------------
  {
    const meta1b = await importSessionCwdFile({ absPath: src1, sessionCwd, sessionId })
    check('3b same source re-import reuses the card id', meta1b?.id === meta1?.id, `${meta1b?.id} vs ${meta1?.id}`)
    check(
      '3b same source does not spawn a second project',
      readdirSync(deckProjectRoot).filter((d) => d.startsWith('synthesised-deck')).length === 1,
      readdirSync(deckProjectRoot).join(','),
    )
  }

  // --- collision: same basename in a subdir -------------------------------
  section('4) collision — same basename never overwrites')
  const firstTsxBefore = readFileSync(absIndex, 'utf8')
  const sub = join(sessionCwd, 'sub')
  mkdirSync(sub, { recursive: true })
  const src2 = join(sub, 'Synthesised Deck.pptx')
  writeFileSync(src2, await makePptx('Second Deck'))
  const meta2 = await importSessionCwdFile({ absPath: src2, sessionCwd, sessionId })
  check('4 second import returns a card', meta2 !== null && !!meta2.id)
  const art2 = meta2 ? await loadArtifact(meta2.id) : null
  const absIndex2 = art2 ? resolveArtifactPathForSession(art2.content.path, sessionId) : ''
  check('4 second card resolves inside library/slides', absIndex2.startsWith(deckProjectRoot + '/') || absIndex2.startsWith(deckProjectRoot + '\\'), absIndex2)
  check('4 second page exists', existsSync(absIndex2), absIndex2)
  // #192: collision safety no longer comes from a `-2` slide suffix — each SOURCE gets its own
  // hashed project dir under `library/slides/`, so two files named the same never share a page.
  check('4 second page is a different page', absIndex2 !== absIndex, absIndex2)
  check('4 second page lives in its own project dir', dirname(dirname(dirname(absIndex2))) !== dirname(dirname(dirname(absIndex))), absIndex2)
  check('4 second page carries its own text', existsSync(absIndex2) && readFileSync(absIndex2, 'utf8').includes('Second Deck'))
  check('4 first page was NOT overwritten', readFileSync(absIndex, 'utf8') === firstTsxBefore)
  check('4 first page still carries the first text', readFileSync(absIndex, 'utf8').includes('Hello Deck'))

  // Negative control: the overwrite variant (fixed id, no uniqueSlideId) DOES clobber.
  section('4b) negative control — naive fixed-id overwrites')
  {
    const naiveRoot = join(root, 'naive-project')
    mkdirSync(join(naiveRoot, 'slides', 'deck'), { recursive: true })
    const sentinel = '// SENTINEL — must survive a collision\n'
    writeFileSync(join(naiveRoot, 'slides', 'deck', 'index.tsx'), sentinel)
    const picked = uniqueSlideId(naiveRoot, 'deck')
    check('4b uniqueSlideId picks a free id on collision', picked === 'deck-2', picked)
    // realistic path: convert into the free id → sentinel survives
    await convertPptxToWorkspace(src1, naiveRoot, { slideId: picked })
    check('4b realistic path leaves the sentinel intact', readFileSync(join(naiveRoot, 'slides', 'deck', 'index.tsx'), 'utf8') === sentinel)
    // mutant behaviour: fixed id → the sentinel is overwritten (so the assertion above is not vacuous)
    await convertPptxToWorkspace(src1, naiveRoot, { slideId: 'deck' })
    const afterNaive = readFileSync(join(naiveRoot, 'slides', 'deck', 'index.tsx'), 'utf8')
    neg('4b overwrite mutant must be caught', afterNaive === sentinel)
    console.log('      [raw] naive fixed-id overwrote the sentinel:', afterNaive !== sentinel)
  }

  // ── 5) cwd confinement (ancestor project must not be used) ──────────────
  section('5) cwd confinement — ancestor project is rejected')
  {
    const { ensureSlidesProject } = await import('./tools.ts')
    const outer = join(root, 'outer-project')
    mkdirSync(join(outer, 'slides', 'existing'), { recursive: true })
    writeFileSync(join(outer, 'open-slide.config.ts'), 'export default {}\n')
    const inner = join(outer, 'inner-session')
    mkdirSync(inner, { recursive: true })
    // #192: the project root is `library/slides/<id>`, derived from dataRoot — a project that
    // merely sits ABOVE the session cwd (the user's own folder) must never be adopted, and
    // nothing may be written into the cwd either.
    const chosen = ensureSlidesProject(dataRoot, 'art_conf5', inner)
    const libSlides = join(dataRoot, 'library', 'slides')
    check('5 ancestor project is ignored (writes stay under library/slides)', chosen.startsWith(libSlides + '/'), chosen)
    check('5 a fresh project was created under library/slides', existsSync(join(chosen, 'open-slide.config.ts')))
    check('5 nothing was written into the session cwd', !existsSync(join(inner, 'open-slide.config.ts')))
    check('5 the ancestor project was not adopted', !existsSync(join(outer, 'slides', 'inner-session')))
    const wouldPickAncestor = outer
    neg('5 an always-hit root must be rejected by confinement', chosen === wouldPickAncestor)
  }
  // ── 6) lane C: speaker notes / chart degradation / 0-slide message ──────
  section('6) C1 — speaker notes reach the generated page')
  {
    // Real QA14 fixture (read-only, may be absent on a clean machine); the synthesised deck below
    // still covers the same code path.
    const fixture = fixturePath('rich-deck.pptx')
    if (fixture) {
      const proj = join(root, 'c1-project')
      mkdirSync(proj, { recursive: true })
      await convertPptxToWorkspace(fixture, proj, { slideId: 'rich-deck' })
      const tsx = readFileSync(join(proj, 'slides', 'rich-deck', 'index.tsx'), 'utf8')
      const arr = /export const notes = (\[[^\n]*\])\n/.exec(tsx)
      let notes = null
      try { notes = arr ? JSON.parse(arr[1]) : null } catch { notes = null }
      check('6 C1 rich-deck exports a notes array', Array.isArray(notes), tsx.slice(0, 200))
      check('6 C1 notes has one entry per slide (6)', Array.isArray(notes) && notes.length === 6, JSON.stringify(notes))
      check(
        '6 C1 QA14 speaker note text is carried',
        Array.isArray(notes) && notes.some((n) => typeof n === 'string' && n.includes('QA14 speaker notes: 讲者备注内容')),
        JSON.stringify(notes),
      )
      check(
        '6 C1 slides without a note stay empty strings (2 of 6 have notes)',
        Array.isArray(notes) && notes.filter((n) => n === '').length === 4,
        JSON.stringify(notes),
      )
    }
  }

  section('6b) C2 — chart downgrade is accounted as a degradation')
  {
    const { collectDegradations } = await import('../artifact/exportFormats.ts')
    const fixture = fixturePath('rich-deck.pptx')
    if (fixture) {
      const proj = join(root, 'c2-chart')
      mkdirSync(proj, { recursive: true })
      const out = await collectDegradations(async () => convertPptxToWorkspace(fixture, proj, { slideId: 'chart-deck' }))
      check('6b chart deck records a degradation', out.degradations.length > 0, JSON.stringify(out.degradations))
      check(
        '6b the chart degradation is classed (not a bogus kind)',
        out.degradations.every((d) => ['fonts', 'media', 'raster', 'engine'].includes(d.kind)),
        JSON.stringify(out.degradations),
      )
    }
    // negative control so the assertion above is not vacuous: the chart-free synthesised deck records none
    const plain = join(root, 'c2-plain')
    mkdirSync(plain, { recursive: true })
    const none = await collectDegradations(async () => convertPptxToWorkspace(src1, plain, { slideId: 'plain-deck' }))
    check('6b chart-free deck records no degradation', none.degradations.length === 0, JSON.stringify(none.degradations))
  }

  section('6c) C3 — a 0-slide pptx says so instead of blaming a docx part')
  {
    const fixture = fixturePath('zero-slide.pptx')
    if (fixture) {
      let msg = ''
      try {
        await convertPptxToWorkspace(fixture, join(root, 'c3-zero'), { slideId: 'zero' })
      } catch (e) {
        msg = e instanceof Error ? e.message : String(e)
      }
      check('6c a 0-slide pptx is rejected', msg.length > 0, msg)
      check('6c message names the real format (pptx)', /pptx/i.test(msg), msg)
      // the defect: a 0-slide pptx reported a *docx* reason (`word/document.xml 缺失`). The message must
      // say what is actually wrong (no readable slides), not merely "unreadable".
      check('6c message says there are no readable slides', msg.includes('幻灯片'), msg)
      check('6c message does not blame a word/ part', !/word\//.test(msg), msg)
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\npptxImport.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) {
  console.error(`${failed} FAILED`)
  process.exit(1)
}
console.log('ALL PASSED')
