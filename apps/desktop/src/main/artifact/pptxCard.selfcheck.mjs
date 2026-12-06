#!/usr/bin/env node
/**
 * Run: node --import tsx apps/desktop/src/main/artifact/pptxCard.selfcheck.mjs
 *
 * QA14 lane D — the pptx import CARD and its warning channel (user-visible).
 *
 *  D1 `.pptx` → workspace page must produce a **deck** card (not a `file` card whose `name` is
 *     `index.tsx`): format 'deck', title keeps `<name>.pptx`, content keeps the slides entry path
 *     plus a first-slide preview html, and the name is the source file — never `index.tsx`.
 *  D2 a failed workspace conversion must put `[E_WORKSPACE_PPTX_IMPORT]` on the ingest warning
 *     channel — including when no fallback card can be built (>24MB source), where the old code
 *     returned "nothing happened" and no reason at all.
 *
 * Real end-to-end (real `importSessionCwdFile` / real `ingestSessionFiles`, tmp dataRoot). The
 * `registerHooks` shim resolves the repo's extensionless TS imports, same as
 * `pptxImport.selfcheck.mjs`; `parseDeck` reads linkedom through a CJS `require`, so a global
 * require is exposed for plain-node ESM.
 */
import { registerHooks, createRequire } from 'node:module'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

globalThis.require = createRequire(import.meta.url)

registerHooks({
  resolve(specifier, context, nextResolve) {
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
    console.error('FAIL:', label, extra !== undefined ? `\n      got: ${JSON.stringify(extra).slice(0, 400)}` : '')
  }
}
function section(t) {
  console.log(`\n── ${t} ─────────────────────────────────────────`)
}

/** Minimal single-slide pptx (one title shape + one image rel). */
function makePptx(text, padBytes = 0) {
  return (async () => {
    const JSZip = (await import('jszip')).default
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    )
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
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="1219200" y="1219200"/><a:ext cx="6096000" cy="1219200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400" b="1"/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>` +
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
    // Padding rides AFTER the media entry so the zip stays readable; only `st.size` matters.
    if (padBytes > 0) zip.file('pad.bin', Buffer.alloc(padBytes, 1))
    return zip.generateAsync({ type: 'nodebuffer' })
  })()
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-pptxcard-'))
const dataRoot = join(root, 'data')
process.env.FATIAO_DATA_ROOT = dataRoot

try {
  const { setArtifactDataRoot, loadArtifact, resolveArtifactPathForSession } = await import('./store.ts')
  const { setSessionsDataRoot, ensureSessionDir } = await import('../session/store.ts')
  const { importSessionCwdFile } = await import('./tools.ts')
  const { ingestSessionFiles, ingestExistingSessionFiles } = await import('../session/ingest.ts')
  setArtifactDataRoot(dataRoot)
  setSessionsDataRoot(dataRoot)

  // ── 1) D1 — .pptx import is a DECK card, not a file card ───────────────────
  section('1) D1 — workspace import cards as a deck')
  const sessionId = 'sess-lane-d-1'
  const sessionCwd = ensureSessionDir(sessionId).absolutePath
  const { writeFileSync } = await import('node:fs')
  const src = join(sessionCwd, 'QA14 Deck.pptx')
  writeFileSync(src, await makePptx('QA14 deck title'))
  const meta = await importSessionCwdFile({ absPath: src, sessionCwd, sessionId })
  check('1 import yields a card', meta !== null && !!meta.id)
  check("1 meta.format is 'deck'", meta?.format === 'deck', meta?.format)
  const doc = meta ? await loadArtifact(meta.id) : null
  check("1 artifact format is 'deck'", doc?.format === 'deck', doc?.format)
  check('1 title keeps the .pptx extension', typeof doc?.title === 'string' && /\.pptx$/i.test(doc.title), doc?.title)
  const content = doc?.content ?? {}
  const entryRel = typeof content['path'] === 'string' ? content['path'] : ''
  check('1 content.path is the slides entry (slides/<id>/index.tsx)', /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(entryRel.replace(/\\/g, '/')), entryRel)
  check("1 content.name is the source file, not 'index.tsx'", content['name'] === 'QA14 Deck.pptx', content['name'])
  // content.path is stored dataRoot-relative (the `store` resolver is the same one the card opens with).
  const entryAbs = entryRel ? resolveArtifactPathForSession(entryRel, sessionId) : ''
  check('1 the workspace page really was written', !!entryAbs && existsSync(entryAbs), entryAbs)
  const previewHtml = typeof content['previewHtml'] === 'string' ? content['previewHtml'] : ''
  check('1 content carries a first-slide preview html', previewHtml.includes('<section') && previewHtml.includes('QA14 deck title'), previewHtml.slice(0, 160))
  check('1 preview html stays within the inline budget (512KB)', previewHtml.length > 0 && previewHtml.length <= 512 * 1024, previewHtml.length)
  check('1 card payload is still the jailed file payload', content['format'] === 'file', content['format'])

  // re-import: same source → same card, still a deck (preview html must not defeat dedup)
  const metaAgain = await importSessionCwdFile({ absPath: src, sessionCwd, sessionId })
  check('1 re-import of the same source reuses the card', metaAgain?.id === meta?.id, `${metaAgain?.id} vs ${meta?.id}`)
  check("1 re-import stays 'deck'", metaAgain?.format === 'deck', metaAgain?.format)

  // ── 2) D2 — the degradation reason reaches the ingest warning channel ─────
  section('2) D2 — failed conversion → [E_WORKSPACE_PPTX_IMPORT] on the ingest warnings')
  {
    const sid = 'sess-lane-d-2'
    ensureSessionDir(sid)
    const stagingRes = await ingestSessionFiles(sid, [
      { name: 'broken.pptx', bytes: new Uint8Array(Buffer.from('not a zip at all')) },
    ])
    check('2 ingest stages without artifactId', stagingRes.ok === true && !(stagingRes.value?.[0])?.artifactId)
    const warnings = []
    const sendRes = await ingestExistingSessionFiles(sid, [{ name: 'broken.pptx', relPath: 'uploads/broken.pptx' }], (w) => warnings.push(...w))
    check('2 send-time imports and returns rows', sendRes.rows.length > 0)
    check('2 warnings are non-empty after send-time', warnings.length > 0, warnings)
    check(
      '2 warning names the workspace pptx import',
      warnings.some((w) => w.includes('E_WORKSPACE_PPTX_IMPORT')),
      warnings,
    )
    check(
      '2 warning does not leak sessionCwd or dataRoot',
      warnings.every((w) => !w.includes(sessionCwd) && !w.includes(dataRoot)),
      warnings,
    )
  }

  // ── 3) D2 — a source too big for ANY card still reports WHY ──────────────
  section('3) D2 — oversized broken pptx: no card, but the reason survives')
  {
    // > FILE_IMPORT_MAX (24MB) → the degraded file-card fallback cannot be built either.
    const sid = 'sess-lane-d-3'
    ensureSessionDir(sid)
    const big = Buffer.concat([Buffer.from('not a zip at all'), Buffer.alloc(25 * 1024 * 1024, 7)])
    const stagingRes = await ingestSessionFiles(sid, [{ name: 'huge-broken.pptx', bytes: new Uint8Array(big) }])
    check('3 ingest stages without artifactId', stagingRes.ok === true && !(stagingRes.value?.[0])?.artifactId)
    const warnings = []
    const sendRes = await ingestExistingSessionFiles(sid, [{ name: 'huge-broken.pptx', relPath: 'uploads/huge-broken.pptx' }], (w) => warnings.push(...w))
    check('3 send-time returns rows', sendRes.rows.length > 0)
    const first = sendRes.rows[0]
    check('3 no card is produced for an oversized unreadable source', !first?.artifactId, first?.artifactId)
    check('3 warnings are non-empty after send-time', warnings.length > 0, warnings)
    check(
      '3 warning names the workspace pptx import',
      warnings.some((w) => w.includes('E_WORKSPACE_PPTX_IMPORT')),
      warnings,
    )
    check(
      '3 warning does not leak sessionCwd or dataRoot',
      warnings.every((w) => !w.includes(sessionCwd) && !w.includes(dataRoot)),
      warnings,
    )
  }

  // ── 4) source guards (the behavioural assertions above are the real gate) ─
  section('4) source guards')
  {
    const toolsSrc = readFileSync(join(here, 'tools.ts'), 'utf8')
    const a = toolsSrc.indexOf("route.target === 'workspace'")
    const b = toolsSrc.indexOf('const previewOf = async (')
    const branch = a >= 0 && b > a ? toolsSrc.slice(a, b) : ''
    check("4 workspace branch exists", branch.length > 200, branch.length)
    check("4 workspace branch formats the card as a deck", /format:\s*'deck'/.test(branch))
    check('4 workspace branch no longer forwards the file-card format', !/format:\s*card\.format/.test(branch))
    check('4 workspace branch reports the degraded reason even without a fallback card', /warns = \[/.test(branch))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\npptxCard.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) {
  console.error(`${failed} FAILED`)
  process.exit(1)
}
console.log('ALL PASSED')
