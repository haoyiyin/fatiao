// ui/kbProgress.selfcheck.mjs — plain-node checks for the pure knowledge UI
// formatting (progress rows + status line + locale keys).
//
// Run: node apps/desktop/resources/plugins/knowledge/ui/kbProgress.selfcheck.mjs
// Paths come from import.meta.url (never process.cwd()).

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { KB_PROGRESS_KEYS, kbStatusLine, progressTagFor } from './kbProgress.mjs'
import { KB_ERROR_MESSAGE } from '../kb-node/errors.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const KB_NS = 'plugin.knowledge.'
// CJK ranges a user-visible EN string must never contain (Han + extensions + CJK
// punctuation + fullwidth forms).
const CJK_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/
// QA9 W3-B: this code had no locale entry at all, so an EN UI rendered the frozen
// zh fallback from kb-node/errors.mjs (「Error:嵌入模型未就绪」).
const EMBED_NOT_READY = 'E_KB_EMBED_NOT_READY'

let fails = 0
function check(name, fn) {
  try {
    fn()
    console.log('PASS ' + name)
  } catch (e) {
    fails++
    console.log('FAIL ' + name + ': ' + (e && e.message ? e.message : String(e)))
  }
}

// Minimal locale table: returns the real (placeholder-bearing) value where the
// assertion cares, the key otherwise. Keys not present here fall back to the key
// itself, which is what a missing translation does at runtime.
const VALUES = {
  'plugin.knowledge.kb.progress.uploading': 'ingesting',
  'plugin.knowledge.kb.progress.embedding': 'ingesting {current}/{total}',
  'plugin.knowledge.kb.progress.done': 'ingest done',
  'plugin.knowledge.kb.error': 'error',
  'plugin.knowledge.kb.status.errorLabel': 'Error: ',
  'plugin.knowledge.kb.state.failed': 'failed',
  'plugin.knowledge.kb.state.loading': 'loading',
  'plugin.knowledge.kb.state.ready': 'ready',
  'plugin.knowledge.kb.models.notReady': 'not ready',
}
const t = (k) => (Object.hasOwn(VALUES, k) ? VALUES[k] : k)

check('progress: uploading -> ingesting label', () => {
  const tag = progressTagFor({ phase: 'uploading', fileId: 'f1', name: 'a.pdf' }, t)
  assert.equal(tag.phase, 'uploading')
  assert.equal(tag.color, 'processing')
  assert.equal(tag.label, 'ingesting')
})

check('progress: embedding renders current/total', () => {
  const tag = progressTagFor({ phase: 'embedding', fileId: 'f1', current: 3, total: 9 }, t)
  assert.equal(tag.phase, 'embedding')
  assert.equal(tag.color, 'processing')
  assert.equal(tag.label, 'ingesting 3/9')
  assert.ok(!tag.label.includes('{current}') && !tag.label.includes('{total}'), 'placeholders must be replaced')
})

check('progress: done -> success', () => {
  const tag = progressTagFor({ phase: 'done', fileId: 'f1' }, t)
  assert.equal(tag.color, 'success')
  assert.equal(tag.label, 'ingest done')
})

check('progress: error -> real error text', () => {
  const tag = progressTagFor({ phase: 'error', fileId: 'f1', error: 'boom', code: 'E_KB_PARSE_FAILED' }, t)
  assert.equal(tag.color, 'error')
  assert.equal(tag.label, 'boom')
})

check('progress: error with no message -> generic error key', () => {
  const tag = progressTagFor({ phase: 'error', fileId: 'f1' }, t)
  assert.equal(tag.label, 'error')
})

check('status: failed renders the real error, never the not-ready suffix', () => {
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'boom', errorCode: 'E_KB_EMBED_NOT_READY' }, t)
  assert.ok(line.includes('boom'), 'failed line must include the error text')
  assert.ok(line.startsWith('Error: '), 'failed line must keep the error label prefix')
  assert.ok(!line.includes('not ready'), 'failed line must NOT append the not-ready suffix')
})

check('status: failed with no error message -> kb.state.failed fallback', () => {
  const line = kbStatusLine({ state: 'failed', modelsReady: false }, t)
  assert.equal(line, 'Error: failed')
  assert.ok(!line.includes('not ready'), 'failed line must NOT append the not-ready suffix')
})

check('status: non-failed non-ready keeps the not-ready suffix', () => {
  const expected = 'loading \u00b7 not ready'
  assert.equal(kbStatusLine({ state: 'initializing', modelsReady: false }, t), expected)
  assert.equal(kbStatusLine({ state: 'idle', modelsReady: false }, t), expected)
})

check('status: ready has no not-ready suffix', () => {
  const line = kbStatusLine({ state: 'ready', modelsReady: true }, t)
  assert.equal(line, 'ready')
  assert.ok(!line.includes('not ready'))
})

check('status: null -> null (caller falls back to ready)', () => {
  assert.equal(kbStatusLine(null, t), null)
  assert.equal(kbStatusLine(undefined, t), null)
})

// ── locale cross-check (both directions) ─────────────────────────────────────
const locales = JSON.parse(readFileSync(join(HERE, '..', 'locales.json'), 'utf8'))
const zh = locales.zh || {}
const en = locales.en || {}
const bare = (k) => k.replace(/^plugin\.knowledge\./, '')

// ── L3: signal-crash / selftest codes localize through kbStatusLine ──────────
// `tZh` is built from the REAL zh table, so a missing locale key fails here (it
// would fall back to the key). `tMissing` simulates a missing translation.
const tZh = (k) => (zh[bare(k)] !== undefined ? zh[bare(k)] : k)
const tMissing = (k) => k

check('status: E_KB_WORKER_CRASHED localizes through kbStatusLine', () => {
  const code = 'E_KB_WORKER_CRASHED'
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tZh)
  assert.ok(line && line.length > 0, 'localized line must be non-empty')
  assert.notEqual(line, 'plugin.knowledge.kb.err.' + code, 'must not be the bare key')
  assert.ok(!line.includes(code), 'must render the translation, not the code')
  assert.ok(line.includes(zh['kb.err.' + code]), 'must include the zh translation')
})

check('status: missing E_KB_WORKER_CRASHED translation falls back to the raw error', () => {
  const code = 'E_KB_WORKER_CRASHED'
  const key = 'plugin.knowledge.kb.err.' + code
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tMissing)
  assert.ok(line && line.length > 0, 'fallback line must be non-empty')
  assert.notEqual(line, key, 'must not be the bare key')
  assert.ok(line.includes('raw'), 'must fall back to the raw error text')
})

check('status: E_KB_EMBED_SELFTEST localizes through kbStatusLine', () => {
  const code = 'E_KB_EMBED_SELFTEST'
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tZh)
  assert.ok(line && line.length > 0, 'localized line must be non-empty')
  assert.notEqual(line, 'plugin.knowledge.kb.err.' + code, 'must not be the bare key')
  assert.ok(!line.includes(code), 'must render the translation, not the code')
  assert.ok(line.includes(zh['kb.err.' + code]), 'must include the zh translation')
})

check('status: missing E_KB_EMBED_SELFTEST translation falls back to the raw error', () => {
  const code = 'E_KB_EMBED_SELFTEST'
  const key = 'plugin.knowledge.kb.err.' + code
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tMissing)
  assert.ok(line && line.length > 0, 'fallback line must be non-empty')
  assert.notEqual(line, key, 'must not be the bare key')
  assert.ok(line.includes('raw'), 'must fall back to the raw error text')
})

// ── QA9 W3-B: E_KB_EMBED_NOT_READY must localize like every other kb.err code ──
const tEn = (k) => (en[bare(k)] !== undefined ? en[bare(k)] : k)

check('locale: kb.err.E_KB_EMBED_NOT_READY exists in zh and en', () => {
  const key = 'kb.err.' + EMBED_NOT_READY
  assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, 'zh missing ' + key)
  assert.ok(typeof en[key] === 'string' && en[key].length > 0, 'en missing ' + key)
})

check('status: E_KB_EMBED_NOT_READY localizes through kbStatusLine', () => {
  const code = EMBED_NOT_READY
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tZh)
  assert.ok(line && line.length > 0, 'localized line must be non-empty')
  assert.notEqual(line, 'plugin.knowledge.kb.err.' + code, 'must not be the bare key')
  assert.ok(!line.includes(code), 'must render the translation, not the code')
  assert.ok(line.includes(zh['kb.err.' + code]), 'must include the zh translation')
})

check('status: E_KB_EMBED_NOT_READY in an en UI renders English with no CJK', () => {
  const code = EMBED_NOT_READY
  const key = 'kb.err.' + code
  assert.ok(typeof en[key] === 'string' && en[key].length > 0, 'en locale value missing for ' + key)
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tEn)
  assert.notEqual(line, 'plugin.knowledge.' + key, 'must not be the bare key')
  assert.ok(!line.includes(code), 'must render the translation, not the code')
  assert.ok(line.includes(en[key]), 'must include the en translation ' + JSON.stringify(en[key]))
  assert.ok(!CJK_RE.test(line), 'en UI status line must contain no CJK, got ' + JSON.stringify(line))
  assert.equal(line, en['kb.status.errorLabel'] + en[key], 'en line must be errorLabel + translation')
})

check('locale: kb.err.E_KB_EMBED_NOT_READY en reuses the kb.models.notReady wording', () => {
  assert.equal(en['kb.err.' + EMBED_NOT_READY], en['kb.models.notReady'], 'en value must match kb.models.notReady')
})

check('locale: kb.err.E_KB_EMBED_NOT_READY zh equals the frozen zh fallback', () => {
  assert.equal(zh['kb.err.' + EMBED_NOT_READY], KB_ERROR_MESSAGE[EMBED_NOT_READY], 'zh value must match errors.mjs fallback')
})

// ── #125: blank-image OCR must localize, never show 文件解析失败/文件内容为空 ──
const OCR_EMPTY = 'E_KB_OCR_EMPTY'
check('locale: kb.err.E_KB_OCR_EMPTY exists in zh and en', () => {
  const key = 'kb.err.' + OCR_EMPTY
  assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, 'zh missing ' + key)
  assert.ok(typeof en[key] === 'string' && en[key].length > 0, 'en missing ' + key)
})
check('locale: kb.err.E_KB_OCR_EMPTY zh equals the frozen zh fallback', () => {
  assert.equal(zh['kb.err.' + OCR_EMPTY], KB_ERROR_MESSAGE[OCR_EMPTY], 'zh value must match errors.mjs fallback')
})
check('locale: kb.err.E_KB_OCR_EMPTY zh never claims the file is empty', () => {
  assert.ok(!zh['kb.err.' + OCR_EMPTY].includes('为空'), 'zh wording must not say empty: ' + zh['kb.err.' + OCR_EMPTY])
})
check('progress: E_KB_OCR_EMPTY row localizes (not the bare key, not the code)', () => {
  const tag = progressTagFor({ phase: 'error', fileId: 'f1', code: OCR_EMPTY }, tZh)
  assert.equal(tag.color, 'error')
  assert.notEqual(tag.label, 'plugin.knowledge.kb.err.' + OCR_EMPTY, 'must not be the bare key')
  assert.ok(!tag.label.includes(OCR_EMPTY), 'must render the translation, not the code')
  assert.ok(tag.label.includes(zh['kb.err.' + OCR_EMPTY]), 'must include the zh translation')
})
check('status: E_KB_OCR_EMPTY en UI renders English with no CJK', () => {
  const key = 'kb.err.' + OCR_EMPTY
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: OCR_EMPTY }, tEn)
  assert.ok(!line.includes(OCR_EMPTY), 'must render the translation, not the code')
  assert.ok(line.includes(en[key]), 'must include the en translation ' + JSON.stringify(en[key]))
  assert.ok(!CJK_RE.test(line), 'en UI status line must contain no CJK, got ' + JSON.stringify(line))
})

check('status: missing E_KB_EMBED_NOT_READY translation falls back to the raw error', () => {
  const code = EMBED_NOT_READY
  const key = 'plugin.knowledge.kb.err.' + code
  const line = kbStatusLine({ state: 'failed', modelsReady: false, error: 'raw', errorCode: code }, tMissing)
  assert.ok(line && line.length > 0, 'fallback line must be non-empty')
  assert.notEqual(line, key, 'must not be the bare key')
  assert.ok(line.includes('raw'), 'must fall back to the raw error text')
})

check('locale: zh and en key sets are identical', () => {
  const zk = Object.keys(zh).sort()
  const ek = Object.keys(en).sort()
  assert.deepEqual(ek, zk, 'zh/en key mismatch')
})

check('locale: every key the progress/status code renders exists in both languages', () => {
  for (const key of KB_PROGRESS_KEYS) {
    assert.ok(zh[bare(key)] !== undefined, 'zh missing ' + bare(key))
    assert.ok(en[bare(key)] !== undefined, 'en missing ' + bare(key))
  }
})

check('locale: kb.progress namespace has no unreferenced strays (reverse direction)', () => {
  const codeProgress = new Set(KB_PROGRESS_KEYS.map(bare).filter((k) => k.startsWith('kb.progress.')))
  const localeProgress = Object.keys(zh).filter((k) => k.startsWith('kb.progress.'))
  for (const k of localeProgress) assert.ok(codeProgress.has(k), 'locale key not referenced by code: ' + k)
  for (const k of codeProgress) assert.ok(localeProgress.includes(k), 'code key missing from locale: ' + k)
})

// Pre-existing keys that must survive the L4 edit (the plan requires keeping
// every existing key; this is a one-time snapshot, not a moving target).
const PRE_EXISTING_KEYS = [
  'nav.label', 'nav.knowledge', 'kb.title', 'kb.create', 'kb.delete', 'kb.empty', 'kb.loadError',
  'kb.nameRequired', 'kb.createPlaceholder', 'kb.rename', 'kb.renamePlaceholder', 'kb.deleteConfirmTitle',
  'kb.deleteConfirmBody', 'kb.addFiles', 'kb.save', 'kb.discard', 'kb.back', 'kb.files', 'kb.pending',
  'kb.ready', 'kb.state.ready', 'kb.state.initializing', 'kb.state.degraded', 'kb.state.error',
  'kb.state.unknown', 'kb.models.notReady', 'kb.status.errorLabel', 'kb.noFiles', 'kb.uploadFailed',
  'kb.upload', 'kb.uploading', 'kb.preparingAudio', 'kb.embedding', 'kb.done', 'kb.error', 'kb.deleteFile',
  'kb.deleteFileConfirmTitle', 'kb.deleteFileConfirmBody', 'kb.commitFailed', 'kb.saveSuccess',
  'kb.unsavedTitle', 'kb.unsavedBody', 'kb.draftAdded', 'common.confirm', 'common.cancel', 'common.delete',
  'kb.embedding.concurrency.label', 'kb.embedding.concurrency.auto', 'kb.embedding.concurrency.hint',
  'kb.embedding.mode.label', 'kb.embedding.mode.local', 'kb.embedding.mode.cloud',
  'kb.embedding.cloud.baseUrl', 'kb.embedding.cloud.apiKey', 'kb.embedding.cloud.model',
  'kb.embedding.cloud.hint', 'kb.embedding.error.cloud', 'kb.err.E_KB_SIDECAR_UNREACHABLE',
  'kb.err.E_KB_BOOTSTRAP_FAILED', 'kb.err.E_KB_PYTHON_NOT_FOUND', 'kb.err.E_KB_INGEST_FAILED',
  'kb.err.E_KB_AUDIO_UNAVAILABLE', 'kb.err.E_KB_NEEDS_REIMPORT', 'kb.needsReimport', 'kb.needsReimportShort',
  // QA9 W3-B: the embed-not-ready code was missing entirely (rendered as zh in an EN UI).
  'kb.err.E_KB_EMBED_NOT_READY',
]

check('locale: every pre-existing key is retained in zh and en', () => {
  for (const k of PRE_EXISTING_KEYS) {
    assert.ok(zh[k] !== undefined, 'zh lost existing key ' + k)
    assert.ok(en[k] !== undefined, 'en lost existing key ' + k)
  }
})

// ── mutation: removing the failed branch must go red ─────────────────────────
async function mutationCheck() {
  const src = readFileSync(join(HERE, 'kbProgress.mjs'), 'utf8')
  const marker = "s.state === 'failed'"
  assert.ok(src.includes(marker), 'mutation target not found in kbProgress.mjs')
  const mutated = src.split(marker).join('false')
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-kbprogress-'))
  try {
    const file = join(dir, 'kbProgress.mutated.mjs')
    writeFileSync(file, mutated)
    const mod = await import(pathToFileURL(file).href)
    const failedStatus = { state: 'failed', modelsReady: false, error: 'boom' }
    const real = kbStatusLine(failedStatus, t)
    const broken = mod.kbStatusLine(failedStatus, t)
    // The real module passes the "renders the error" assertion...
    assert.ok(real.includes('boom'), 'real module must render the error text')
    assert.ok(!real.includes('not ready'), 'real module must not append notReady on failed')
    // ...the mutated one fails it, i.e. this selfcheck is mutation-sensitive.
    assert.ok(!broken.includes('boom'), 'mutated module unexpectedly still rendered the error')
    assert.ok(broken.includes('not ready'), 'mutated module must fall through to notReady')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log('PASS mutation: removing the failed branch changes the result (selfcheck goes red)')
}

await mutationCheck().catch((e) => {
  fails++
  console.log('FAIL mutation: ' + (e && e.message ? e.message : String(e)))
})

if (fails) {
  console.error(fails + ' failed')
  process.exit(1)
}
console.log('all PASS')
