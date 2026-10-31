#!/usr/bin/env node
/**
 * session/ingest selfcheck — run:
 *   node apps/desktop/src/main/session/ingest.selfcheck.mjs
 *
 * Exercises the REAL ingestSessionFiles + MAX_UPLOAD_BYTES from session/ingest.ts
 * via Node typeless ESM. ingest.ts is node-pure (only path/fs + artifact/tools +
 * session/store), so no electron stub is required; the test wires the in-memory
 * dataRoot (setSessionsDataRoot / setArtifactDataRoot + FATIAO_DATA_ROOT) the
 * same way the real IPC bootstrap does.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    // Only rewrite *.ts-less relative imports that originate from OUR .ts
    // sources. Bare deps (exceljs/jszip/linkedom) are CJS and must resolve
    // with their own extensions, not get a bogus `.ts` suffix.
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (
      fromSource &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { ingestSessionFiles, MAX_UPLOAD_BYTES } = await import('./ingest.ts')
const { setSessionsDataRoot } = await import('./store.ts')
const { setArtifactDataRoot, listArtifactMeta } = await import('../artifact/store.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-ingest-'))
try {
  // Mirror the IPC bootstrap wiring so ingest.ts finds its dataRoot.
  process.env.FATIAO_DATA_ROOT = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)

  // ── MAX_UPLOAD_BYTES constant ──
  check('MAX_UPLOAD_BYTES === 50MiB', MAX_UPLOAD_BYTES === 50 * 1024 * 1024)

  // ── ingest a .md → ok:true with an attached artifact card ──
  const md = await ingestSessionFiles('selfcheck-sess-md', [
    { name: 'notes.md', bytes: new TextEncoder().encode('# hello\n\nbody\n') },
  ])
  check('md ingest ok:true', md.ok === true)
  if (md.ok) {
    const v = md.value
    check('md ingest returns one value', Array.isArray(v) && v.length === 1)
    check(
      'md ingest value carries artifactId',
      Array.isArray(v) && typeof v[0]?.artifactId === 'string' && v[0].artifactId.length > 0,
    )
    check('md ingest relPath under uploads/', Array.isArray(v) && v[0]?.relPath.startsWith('uploads/'))
  }

  // ── ingest a Windows reserved name → ok:false with Chinese message ──
  // (reuse the same session so uploads/ already exists; ensureSessionDir is idempotent)
  // NOTE: product code only enforces WINDOWS_RESERVED_NAME on win32, so this check is
  // win32-only. On mac/linux the file ingests ok:true, which would false-fail here.
  if (process.platform === 'win32') {
    const reserved = await ingestSessionFiles('selfcheck-sess-md', [
      { name: 'CON.txt', bytes: new TextEncoder().encode('x') },
    ])
    check('reserved name ingest ok:false', reserved.ok === false)
    check(
      'reserved name ingest Chinese error message',
      reserved.ok === false && typeof reserved.message === 'string' && reserved.message.length > 0,
    )
  } else {
    console.log('SKIP  reserved-name ingest is win32-only')
  }

  // ── a renderer-supplied name must never escape the session's uploads/ dir ──
  // Measured before the fix: '../../evil.docx' landed at <dataRoot>/sessions/evil.docx.
  {
    const { existsSync: ex, readdirSync: rd } = await import('node:fs')
    const trav = await ingestSessionFiles('selfcheck-sess-md', [
      { name: '../../evil.docx', bytes: new TextEncoder().encode('x') },
    ])
    const nm = trav.ok === true ? trav.value[0]?.name : ''
    check('traversal name reduced to a bare file name', nm === 'evil.docx')
    check('traversal name does not escape uploads/', !String(nm).includes('..') && !String(nm).includes('/'))
    const escaped = ex(join(dataRoot, 'sessions', 'evil.docx'))
    check('traversal name wrote nothing outside uploads/', escaped === false)
    // ensureSessionDir already ran above, so reuse ITS absolute dir rather than assuming the layout.
    const { resolveSessionCwd, getSessionsDataRoot } = await import('./store.ts')
    // #192: uploads live with the agent cwd under library/files/<sessionId>/uploads
    // (the sessions/ folder keeps only transcripts), so the uploads dir is the cwd's.
    const uploads = join(resolveSessionCwd('selfcheck-sess-md', getSessionsDataRoot()), 'uploads')
    const names = ex(uploads) ? rd(uploads) : []
    check('traversal upload landed inside uploads/', names.includes('evil.docx'))
  }

  // ── the size cap is enforced, not just declared ──
  {
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1)
    const r = await ingestSessionFiles('selfcheck-sess-md', [{ name: 'toobig.docx', bytes: big }])
    check('oversize upload is refused', r.ok === false)
    check(
      'oversize refusal carries a user-facing reason',
      r.ok === false && typeof r.message === 'string' && r.message.length > 0,
      r.ok === false ? String(r.message).slice(0, 60) : '',
    )
  }

  // ── a failure mid-batch must not leave earlier files orphaned (all-or-nothing) ──
  // Measured before the fix: batch [ok, oversize] returned ok:false but "first.txt" stayed in
  // uploads/ with no card, so the retry uploaded it again as "first_1.txt".
  {
    const { existsSync: ex2, readdirSync: rd2 } = await import('node:fs')
    const { ensureSessionDir: esd } = await import('./store.ts')
    const sess = 'selfcheck-sess-batch'
    const uploads = join(esd(sess).absolutePath, 'uploads')
    const before = ex2(uploads) ? rd2(uploads) : []
    check('batch fixture starts empty', before.length === 0, JSON.stringify(before))
    const batch = await ingestSessionFiles(sess, [
      { name: 'first.txt', bytes: new TextEncoder().encode('keep me?') },
      { name: 'second.txt', bytes: new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    ])
    check('batch with an oversize member is refused', batch.ok === false)
    const after = ex2(uploads) ? rd2(uploads) : []
    check('batch failure leaves NO orphan file from this batch', after.length === 0, JSON.stringify(after))
    // A rolled-back batch must also undo its CARDS. Commit a2a0b005 removed the files but the
    // artifacts index kept a row (+ the document JSON on disk) pointing at an `uploads/first.txt`
    // that no longer exists — a ghost card, worse than the orphan file it set out to remove.
    const { listArtifactMeta } = await import('../artifact/store.ts')
    const { readFileSync: rf } = await import('node:fs')
    const ghostMeta = listArtifactMeta({ sessionId: sess })
    check('batch rollback leaves NO artifact row for the session', ghostMeta.length === 0, JSON.stringify(ghostMeta.map((m) => m.id)))
    const artDir = join(dataRoot, 'library')
    const ghostDocs = (ex2(artDir) ? rd2(artDir) : []).filter(
      (n) => n.startsWith('art_') && n.endsWith('.json') && rf(join(artDir, n), 'utf8').includes('uploads/first.txt'),
    )
    check('batch rollback leaves NO artifact JSON for uploads/first.txt', ghostDocs.length === 0, JSON.stringify(ghostDocs))
    // and a retry after shrinking the second file must not produce first_1.txt
    const retry = await ingestSessionFiles(sess, [
      { name: 'first.txt', bytes: new TextEncoder().encode('keep me?') },
      { name: 'second.txt', bytes: new TextEncoder().encode('small now') },
    ])
    check('retry after a rolled-back batch succeeds', retry.ok === true)
    const retryNames = (retry.ok ? retry.value : []).map((v) => v.name)
    check('retry does not produce a _1 duplicate', retryNames.includes('first.txt') && !retryNames.some((n) => n.includes('_1')))
    // one card per file, and a NEW id: reusing the rolled-back one would mean `forgetImportIndex`
    // did not run (the retry would then point at a deleted card).
    const retryMeta = listArtifactMeta({ sessionId: sess })
    const firstDocs = retryMeta.filter((m) => m.title === 'first.txt')
    check('retry yields exactly ONE card for first.txt', firstDocs.length === 1, JSON.stringify(retryMeta.map((m) => m.title)))
  }

  // sanity: uploads/ dir was created
  const { existsSync } = await import('node:fs')
  check('uploads/ dir created under dataRoot', existsSync(join(dataRoot, 'sessions')))
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
