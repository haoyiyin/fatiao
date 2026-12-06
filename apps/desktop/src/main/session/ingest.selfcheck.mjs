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

const { ingestSessionFiles, MAX_UPLOAD_BYTES, resolveUploadName, isReservedUploadName, ingestExistingSessionFiles } = await import('./ingest.ts')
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

  // ── ingest a .md → selection phase stages without artifactId, send-time gets it ──
  const staging = await ingestSessionFiles('selfcheck-sess-md', [
    { name: 'notes.md', bytes: new TextEncoder().encode('# hello\n\nbody\n') },
  ])
  check('staging ok:true', staging.ok === true)
  if (staging.ok) {
    const v = staging.value
    check('staging returns one value', Array.isArray(v) && v.length === 1)
    check('staging does NOT carry artifactId', !v[0]?.artifactId)
    check('staging relPath under uploads/', Array.isArray(v) && v[0]?.relPath.startsWith('uploads/'))
  }
  // Send-time path: ensure session dir + ingestExistingSessionFiles stamps artifactId.
  if (staging.ok) {
    const { ensureSessionDir } = await import('./store.ts')
    const sessDir = ensureSessionDir('selfcheck-sess-md')
    const sendTime = await ingestExistingSessionFiles('selfcheck-sess-md', staging.value)
    check('send-time ok:true', Array.isArray(sendTime.rows))
    if (Array.isArray(sendTime.rows)) {
      check('send-time returns one value', sendTime.rows.length === 1)
      check('send-time DOES carry artifactId', sendTime.rows.every((r) => typeof r.artifactId === 'string' && r.artifactId.length > 0))
    }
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

  // ── Windows reserved stems: the prefix before the FIRST dot decides ──
  // Measured on win11 before the fix: the guard took the stem with `lastIndexOf('.')`,
  // so `nul.tar.gz` (`nul.tar`) and `con.backup.txt` (`con.backup`) missed the device
  // table and were WRITTEN into uploads/. Win32 matches the device name against the
  // text before the first dot, so every one of these must be refused on win32.
  {
    const reserved = [
      'CON.txt',
      'nul.tar.gz',
      'con.backup.txt',
      'LPT1.a.b',
      'aux.v1.0.docx',
      'COM9.tar.gz',
      'prn',
      'nul',
    ]
    for (const name of reserved) {
      check(`win32 reserved name is refused: ${name}`, resolveUploadName(name, 'win32').kind === 'refuse')
      check(`isReservedUploadName(${name})`, isReservedUploadName(name) === true)
    }
    const verdict = resolveUploadName('nul.tar.gz', 'win32')
    check(
      'reserved refusal carries E_UPLOAD_RESERVED_NAME',
      verdict.kind === 'refuse' && verdict.envelope.fatiaoCode === 'E_UPLOAD_RESERVED_NAME',
      verdict.kind === 'refuse' ? String(verdict.envelope.fatiaoCode) : verdict.kind,
    )
    // The same rule must NOT over-reach: a leading dot means the whole name is the stem
    // (`.nul` ≠ `nul`), and only the text before the first dot is compared, so these are
    // ordinary filenames on win32 too.
    const allowed = ['.nul', '.aux', 'console.txt', 'null.md', 'my.nul', 'auxiliary-notes.md', 'lpt1x.txt', 'com0.txt']
    for (const name of allowed) {
      check(`not a reserved stem: ${name}`, isReservedUploadName(name) === false)
      check(`win32 accepts ${name}`, resolveUploadName(name, 'win32').kind === 'ok')
    }
    // Product behaviour stays win32-only (the gate is a Windows rule, not a policy).
    check('non-win32 still accepts a reserved stem', resolveUploadName('nul.tar.gz', 'linux').kind === 'ok')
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
    const { ensureSessionDir } = await import('./store.ts')
    const uploads = join(ensureSessionDir('selfcheck-sess-md').absolutePath, 'uploads')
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
    const artDir = join(dataRoot, 'artifacts')
    const ghostDocs = (ex2(artDir) ? rd2(artDir) : []).filter(
      (n) => n.startsWith('art_') && n.endsWith('.json') && rf(join(artDir, n), 'utf8').includes('uploads/first.txt'),
    )
    check('batch rollback leaves NO artifact JSON for uploads/first.txt', ghostDocs.length === 0, JSON.stringify(ghostDocs))
    // and a retry after shrinking the second file must not produce first_1.txt
    const retry = await ingestSessionFiles(sess, [
      { name: 'first.txt', bytes: new TextEncoder().encode('keep me?') },
      { name: 'second.txt', bytes: new TextEncoder().encode('small now') },
    ])
    check('retry staging ok:true', retry.ok === true)
    if (retry.ok) {
      const rv = retry.value
      check('retry staging has no _1', !rv[0]?.name.includes('_1'))
      check('retry staging does NOT carry artifactId', !rv[0]?.artifactId)
      // Send-time: ensureSessionDir + ingestExistingSessionFiles stamps artifactId.
      const { ensureSessionDir } = await import('./store.ts')
      const sessDir = ensureSessionDir(sess)
      const sendTime = await ingestExistingSessionFiles(sess, rv)
      check('retry send-time ok:true', Array.isArray(sendTime.rows))
      if (Array.isArray(sendTime.rows)) {
        check('retry send-time returns two values', sendTime.rows.length === 2)
        check('retry send-time DOES carry artifactId', sendTime.rows.every((r) => typeof r.artifactId === 'string' && r.artifactId.length > 0))
      }
    }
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
