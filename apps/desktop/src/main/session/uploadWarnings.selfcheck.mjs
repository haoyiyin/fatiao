#!/usr/bin/env node
/**
 * session/uploadWarnings selfcheck — run:
 *   node apps/desktop/src/main/session/uploadWarnings.selfcheck.mjs
 *
 * Guards the additive `warnings?: UploadWarning[]` channel on the upload result:
 *  - a 0-byte file still lands (value entry) but carries a warning and NO card;
 *  - a control-char-only name is skipped and reported (never a silent drop);
 *  - a normal file carries no warnings (regression: channel stays absent);
 *  - every coded warning survives a round trip through `localizeUploadWarnings()`
 *    in both locales — the fix for WIN-A6-01 / MAC-A6-01, where the same toast
 *    printed a Chinese literal on an English UI because the warning had no code.
 *
 * Drives the REAL ingestSessionFiles (node-pure) with an in-memory dataRoot,
 * mirroring ingest.selfcheck.mjs wiring.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

const { ingestSessionFiles, emptyFileWarning, skippedNamesWarning, duplicateFileWarning } = await import('./ingest.ts')
const {
  uploadWarning,
  UPLOAD_WARN_DUPLICATE,
  UPLOAD_WARN_EMPTY,
  UPLOAD_WARN_RENAMED,
  UPLOAD_WARN_SKIPPED_NAMES,
  UPLOAD_WARN_CSV_ROWS,
  UPLOAD_WARN_CODES,
} = await import('./uploadErrorText.ts')
const { localizeUploadWarnings, uploadWarningSeparator } = await import('../../renderer/src/chat/toast.ts')
const { setCurrentLocale, localeDisplayName, resetLocaleOverlays } = await import(
  '../../renderer/src/i18n/i18n.ts'
)
const { setSessionsDataRoot } = await import('./store.ts')
const { setArtifactDataRoot } = await import('../artifact/store.ts')

let failed = 0
let passed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

/** Helper envelopes are objects now, so string-shape asserts read `.message`. */
const text = (w) => (typeof w === 'string' ? w : w.message)

const enc = new TextEncoder()
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-uploadwarn-'))
try {
  process.env.FATIAO_DATA_ROOT = dataRoot
  setSessionsDataRoot(dataRoot)
  setArtifactDataRoot(dataRoot)

  // ── helper text shape ──
  check('emptyFileWarning mentions size + card', /空文件|0 字节/.test(text(emptyFileWarning('a.md'))))
  check('skippedNamesWarning counts', text(skippedNamesWarning(1)).startsWith('1 '))
  check('duplicateFileWarning names the file', text(duplicateFileWarning('a.md')).includes('a.md'))

  // ── the four codes are stable + envelope-shaped ──
  // Renderer keys are `chat.warn.<fatiaoCode>`, so the code IS the contract: a
  // drifted code silently falls back to the zh `message` on every UI language.
  const CODE_CASES = [
    [UPLOAD_WARN_DUPLICATE, { name: 'dup.txt' }],
    [UPLOAD_WARN_EMPTY, { name: 'empty.md' }],
    [UPLOAD_WARN_RENAMED, { from: '\u0001.docx', to: 'file.docx' }],
    [UPLOAD_WARN_SKIPPED_NAMES, { count: 3 }],
    // #158: the CSV row-cap degradation has its own code — the file is small, the ROW count is
    // what exceeded the limit, so it must never reuse the 524288-character code.
    [UPLOAD_WARN_CSV_ROWS, { name: 'big.csv', rows: 2001, limit: 2000 }],
  ]
  for (const [code, vars] of CODE_CASES) {
    const env = uploadWarning(code, vars)
    check(`${code}: fatiaoCode === code`, env.fatiaoCode === code)
    check(`${code}: message is a non-empty zh fallback`, typeof env.message === 'string' && /[\u4e00-\u9fff]/.test(env.message))
    check(`${code}: code ∈ UPLOAD_WARN_CODES`, UPLOAD_WARN_CODES.has(code))
  }
  check('five warn codes, no extras', UPLOAD_WARN_CODES.size === 5)
  // Placeholders and vars must agree: the zh fallback and the en dict are
  // interpolated from the same key set, so a var the envelope drops renders '{x}'.
  check('renamed envelope keeps from+to', uploadWarning(UPLOAD_WARN_RENAMED, { from: 'a', to: 'b' }).vars.to === 'b')
  check('skipped envelope keeps the count', uploadWarning(UPLOAD_WARN_SKIPPED_NAMES, { count: 7 }).vars.count === 7)

  // ── localization: en must be Latin-only, zh must stay Chinese ──
  const CJK = /[\u4e00-\u9fff]/
  const allCoded = CODE_CASES.map(([code, vars]) => uploadWarning(code, vars))
  const enLines = localizeUploadWarnings(allCoded, 'en')
  const zhLines = localizeUploadWarnings(allCoded, 'zh')
  check('localize: one line per warning, none dropped', enLines.length === CODE_CASES.length && zhLines.length === CODE_CASES.length)
  // Diagnostic surface: this is the assertion the ticket turns on — an English UI
  // must not get Chinese text out of the warning channel.
  for (const line of enLines) {
    if (CJK.test(line)) console.log(`      en line still has CJK: ${line}`)
  }
  check('localize en: no CJK', enLines.every((l) => !CJK.test(l)))
  check('localize zh: still Chinese', zhLines.every((l) => CJK.test(l)))
  check('localize en/zh differ', JSON.stringify(enLines) !== JSON.stringify(zhLines))
  check('localize en: vars interpolated', enLines[1].includes('empty.md') && enLines[3].includes('3'))
  check('localize zh: vars interpolated', zhLines[1].includes('empty.md') && zhLines[3].includes('3'))

  // The real ingest channel carries the same envelopes end-to-end. The fixture
  // avoids .docx on purpose: that path also emits the artifact importer's
  // plain-text degradation reason, which is a different (non-coded) channel.
  const fromIngest = (await ingestSessionFiles('sess-localize', [
    { name: 'empty.md', bytes: new Uint8Array(0) },
    { name: '\u0001\u0002.txt', bytes: enc.encode('x') },
  ])).warnings ?? []
  const codedOnly = fromIngest.filter((w) => typeof w !== 'string')
  check('localize: ingest emits coded envelopes', codedOnly.length === 2)
  check(
    'localize: ingest envelopes are Chinese-free in en',
    localizeUploadWarnings(codedOnly, 'en').every((l) => !CJK.test(l)),
  )
  // Plain-string warnings (artifact importer reasons) must pass through untouched.
  check(
    'localize: plain strings pass through',
    JSON.stringify(localizeUploadWarnings(['[E_X] 降级为文件卡'], 'en')) === JSON.stringify(['[E_X] 降级为文件卡']),
  )
  check('localize: unknown code falls back to message', JSON.stringify(localizeUploadWarnings([{ message: 'm', fatiaoCode: 'E_NOPE' }], 'en')) === JSON.stringify(['m']))
  check('localize: empty/undefined is empty', localizeUploadWarnings(undefined, 'en').length === 0)
  check('separator is CJK punctuation only for zh', uploadWarningSeparator('zh') === '；' && uploadWarningSeparator('en') === ', ')
  check('separator follows a zh-* tag', uploadWarningSeparator('zh-Hant') === '；' && uploadWarningSeparator('ja') === ', ')

  // Source guard: BOTH composer upload paths route the channel through the
  // localizer. A single missed site is exactly the bug this ticket fixes, and it
  // is invisible in a pure assert (the toast still shows the zh literal).
  const composerSrc = readFileSync(new URL('../../renderer/src/chat/ChatComposer.tsx', import.meta.url), 'utf8')
  const localizeSites = composerSrc.match(/msg\.warning\(\s*localizeUploadWarnings\(/g) ?? []
  check('ChatComposer localizes warnings at both upload sites', localizeSites.length === 2)
  check("ChatComposer no longer joins raw warnings with '；'", !composerSrc.includes(".warnings.join('；')"))

  // ── localeDisplayName: the name of a language, in the UI's language ──
  // MAC-A8-02: every non-zh UI showed the English column, so an ar UI listed
  // "Chinese (Simplified) / English / Japanese".
  resetLocaleOverlays()
  for (const ui of ['ar', 'ja', 'ko', 'ru']) {
    setCurrentLocale(ui)
    const row = ['zh', 'en', 'ja', 'ko', 'ru'].map((code) => `${code}=${localeDisplayName(code)}`)
    console.log(`      localeDisplayName under '${ui}': ${row.join(' ')}`)
  }
  setCurrentLocale('ar')
  check("ar UI names Arabic in Arabic", localeDisplayName('ar') === 'العربية')
  check("ar UI names English in Arabic", localeDisplayName('en') === 'الإنجليزية')
  check('ar UI names ja/ko/ru in Arabic (not English)', [
    localeDisplayName('ja'),
    localeDisplayName('ko'),
    localeDisplayName('ru'),
  ].every((s) => CJK.test(s) === false && !/Japanese|Korean|Russian/.test(s)))
  setCurrentLocale('ja')
  check("ja UI self-name", localeDisplayName('ja') === '日本語')
  check("ja UI names en in Japanese", localeDisplayName('en') === '英語')
  setCurrentLocale('zh')
  check("zh UI keeps the self-name column", localeDisplayName('ja') === '日本語')
  setCurrentLocale('en')
  check("en UI names zh/en/ja in English", localeDisplayName('zh') === 'Chinese (Simplified)' && localeDisplayName('en') === 'English' && localeDisplayName('ja') === 'Japanese')
  check('unknown code still falls back to itself', localeDisplayName('xx') === 'xx')
  setCurrentLocale('zh')

  // ── 0-byte file: still lands, warns, no card ──
  const zero = await ingestSessionFiles('sess-zero', [
    { name: 'empty.md', bytes: new Uint8Array(0) },
  ])
  check('zero: ok:true', zero.ok === true)
  check('zero: value keeps the entry', zero.ok === true && zero.value.length === 1)
  check('zero: no artifactId', zero.ok === true && zero.value[0]?.artifactId === undefined)
  check('zero: warnings non-empty', zero.ok === true && Array.isArray(zero.warnings) && zero.warnings.length > 0)
  check('zero: warning is a coded envelope', zero.ok === true && zero.warnings?.[0]?.fatiaoCode === 'E_UPLOAD_WARN_EMPTY')
  check('zero: warning names the file + empty', zero.ok === true && zero.warnings?.some((w) => text(w).includes('empty.md') && text(w).includes('空文件')))

  // ── control-char-only name: skipped + reported (not silent) ──
  const skipped = await ingestSessionFiles('sess-skip', [
    { name: '\u0001\u0002', bytes: enc.encode('x') },
  ])
  check('skip: ok:true', skipped.ok === true)
  check('skip: value is empty', skipped.ok === true && skipped.value.length === 0)
  check('skip: warnings mention skipped', skipped.ok === true && skipped.warnings?.some((w) => text(w).includes('跳过')))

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
    renamed.ok === true && renamed.warnings?.some((w) => text(w).includes('file.docx') && text(w).includes('已改名')),
  )

  // ── a real dotfile (no control chars) keeps its name ──
  const dotfile = await ingestSessionFiles('sess-dot', [
    { name: '.gitignore', bytes: enc.encode('node_modules\n') },
  ])
  check('dotfile: keeps .gitignore', dotfile.ok === true && dotfile.value[0]?.name === '.gitignore')
  check('dotfile: no warnings', dotfile.ok === true && dotfile.warnings === undefined)

  // ── normal file: no warnings at selection (regression) ──
  const normal = await ingestSessionFiles('sess-ok', [
    { name: 'notes.md', bytes: enc.encode('# hello\n\nbody\n') },
  ])
  check('normal: ok:true without card', normal.ok === true && normal.value[0]?.artifactId === undefined)
  check('normal: warnings absent', normal.ok === true && normal.warnings === undefined)

  // ── Send-time creates cards for normal files ──
  const { ingestExistingSessionFiles } = await import('./ingest.ts')
  const { ensureSessionDir } = await import('./store.ts')
  ensureSessionDir('sess-ok')
  const normalResult = await ingestExistingSessionFiles('sess-ok', normal.value)
  check('normal send-time: got card', typeof normalResult.rows[0]?.artifactId === 'string')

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

console.log(`\n${passed} passed, ${failed} failed`)
console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
