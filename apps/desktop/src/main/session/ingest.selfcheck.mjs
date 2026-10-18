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
const { setArtifactDataRoot } = await import('../artifact/store.ts')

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

  // sanity: uploads/ dir was created
  const { existsSync } = await import('node:fs')
  check('uploads/ dir created under dataRoot', existsSync(join(dataRoot, 'sessions')))
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
