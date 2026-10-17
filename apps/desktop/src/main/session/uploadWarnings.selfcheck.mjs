#!/usr/bin/env node
/**
 * session/uploadWarnings selfcheck — run:
 *   node apps/desktop/src/main/session/uploadWarnings.selfcheck.mjs
 *
 * Guards the additive `warnings?: string[]` channel on the upload result:
 *  - a 0-byte file still lands (value entry) but carries a warning and NO card;
 *  - a control-char-only name is skipped and reported (never a silent drop);
 *  - a normal file carries no warnings (regression: channel stays absent).
 *
 * Drives the REAL ingestSessionFiles (node-pure) with an in-memory dataRoot,
 * mirroring ingest.selfcheck.mjs wiring.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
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

const { ingestSessionFiles, emptyFileWarning, skippedNamesWarning } = await import('./ingest.ts')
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

const enc = new TextEncoder()
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-uploadwarn-'))
try {
  process.env.FATIAO_DATA_ROOT = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)

  // ── helper text shape ──
  check('emptyFileWarning mentions size + card', /空文件|0 字节/.test(emptyFileWarning('a.md')))
  check('skippedNamesWarning counts', skippedNamesWarning(1).startsWith('1 '))

  // ── 0-byte file: still lands, warns, no card ──
  const zero = await ingestSessionFiles('sess-zero', [
    { name: 'empty.md', bytes: new Uint8Array(0) },
  ])
  check('zero: ok:true', zero.ok === true)
  check('zero: value keeps the entry', zero.ok === true && zero.value.length === 1)
  check('zero: no artifactId', zero.ok === true && zero.value[0]?.artifactId === undefined)
  check('zero: warnings non-empty', zero.ok === true && Array.isArray(zero.warnings) && zero.warnings.length > 0)
  check('zero: warning names the file + empty', zero.ok === true && zero.warnings?.some((w) => w.includes('empty.md') && w.includes('空文件')))

  // ── control-char-only name: skipped + reported (not silent) ──
  const skipped = await ingestSessionFiles('sess-skip', [
    { name: '\u0001\u0002', bytes: enc.encode('x') },
  ])
  check('skip: ok:true', skipped.ok === true)
  check('skip: value is empty', skipped.ok === true && skipped.value.length === 0)
  check('skip: warnings mention skipped', skipped.ok === true && skipped.warnings?.some((w) => w.includes('跳过')))

  // ── control chars + real extension: lands under a VISIBLE name, and says so ──
  // Stripping alone left `.docx` ⇒ hidden dotfile, no card, no message (QA14 wave4).
  const renamed = await ingestSessionFiles('sess-renamed', [
    { name: '\u0001\u0002.docx', bytes: enc.encode('x') },
  ])
  check('renamed: ok:true', renamed.ok === true)
  check('renamed: lands as file.docx', renamed.ok === true && renamed.value[0]?.name === 'file.docx')
  check(
    'renamed: relPath not a dotfile',
    renamed.ok === true && renamed.value[0]?.relPath === 'uploads/file.docx',
  )
  check(
    'renamed: warning names original + fallback',
    renamed.ok === true && renamed.warnings?.some((w) => w.includes('file.docx') && w.includes('已改名')),
  )

  // ── a real dotfile (no control chars) keeps its name ──
  const dotfile = await ingestSessionFiles('sess-dot', [
    { name: '.gitignore', bytes: enc.encode('node_modules\n') },
  ])
  check('dotfile: keeps .gitignore', dotfile.ok === true && dotfile.value[0]?.name === '.gitignore')
  check('dotfile: no warnings', dotfile.ok === true && dotfile.warnings === undefined)

  // ── normal file: no warnings (regression) ──
  const normal = await ingestSessionFiles('sess-ok', [
    { name: 'notes.md', bytes: enc.encode('# hello\n\nbody\n') },
  ])
  check('normal: ok:true with card', normal.ok === true && typeof normal.value[0]?.artifactId === 'string')
  check('normal: warnings absent', normal.ok === true && normal.warnings === undefined)

  // ── mixed batch: both files land, one warning ──
  const mixed = await ingestSessionFiles('sess-mix', [
    { name: 'empty.txt', bytes: new Uint8Array(0) },
    { name: 'notes.md', bytes: enc.encode('# hi\n') },
  ])
  check('mixed: both entries land', mixed.ok === true && mixed.value.length === 2)
  check('mixed: warnings present', mixed.ok === true && (mixed.warnings?.length ?? 0) > 0)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
