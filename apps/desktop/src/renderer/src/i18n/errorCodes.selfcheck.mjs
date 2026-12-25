#!/usr/bin/env node
/**
 * Shared error-code i18n coverage gate.
 * Run: node --import tsx apps/desktop/src/renderer/src/i18n/errorCodes.selfcheck.mjs
 *
 * Why: `packages/shared/src/errors.ts` is the closed set of user-visible E_* codes.
 * The renderer resolves `chat.err.<code>` for those codes; a missing key falls back
 * to raw text or the key name. This gate pins:
 *   1. every E_* exported by shared/errors.ts has a non-empty zh + en mapping in
 *      i18n.ts and in all 7 shipped locale JSON files;
 *   2. all 7 locale JSON files match the en key set with zero missing or empty keys.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO = fileURLToPath(new URL('../../../../../..', import.meta.url))
const i18nPath = join(HERE, 'i18n.ts')
const localesDir = join(HERE, 'locales')
const errorsPath = join(REPO, 'packages', 'shared', 'src', 'errors.ts')

const i18nSrc = readFileSync(i18nPath, 'utf8')
const errorsSrc = readFileSync(errorsPath, 'utf8')

function extractObj(startMarker) {
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) throw new Error(`not found: ${startMarker}`)
  const open = i18nSrc.indexOf('{', s)
  let i = open
  let depth = 0
  for (; i < i18nSrc.length; i++) {
    const c = i18nSrc[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        i++
        break
      }
    }
  }
  return Function('return ' + i18nSrc.slice(open, i))()
}

const zh = extractObj('const zh: Record<MessageKey, string> = {')
const en = extractObj('const en: Record<MessageKey, string> = {')
const sharedCodes = [...errorsSrc.matchAll(/^\s+\w+:\s+'(E_[A-Z0-9_]+)'/gm)].map((m) => m[1])

const FILE_LOCALES = ['zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
const packs = Object.fromEntries(
  FILE_LOCALES.map((code) => [
    code,
    JSON.parse(readFileSync(join(localesDir, `${code}.json`), 'utf8')),
  ]),
)

let pass = 0
const check = (name, fn) => {
  fn()
  pass++
  console.log(`PASS  ${name}`)
}

check('shared/errors.ts exports the 56 E_* codes', () => {
  assert.equal(sharedCodes.length, 56, `got ${sharedCodes.length}`)
  assert.equal(new Set(sharedCodes).size, 56, 'duplicate E_* codes')
})

const errorKey = (code) => `chat.err.${code}`
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

check('every shared E_* code maps to non-empty zh + en copy in i18n.ts', () => {
  for (const code of sharedCodes) {
    const key = errorKey(code)
    assert.ok(key in zh, `zh missing ${key}`)
    assert.ok(key in en, `en missing ${key}`)
    assert.ok(isNonEmptyString(zh[key]), `zh empty ${key}`)
    assert.ok(isNonEmptyString(en[key]), `en empty ${key}`)
  }
})

check('every shared E_* code maps to non-empty copy in all 7 locale JSON files', () => {
  for (const locale of FILE_LOCALES) {
    const dict = packs[locale]
    for (const code of sharedCodes) {
      const key = errorKey(code)
      assert.ok(key in dict, `${locale} missing ${key}`)
      assert.ok(isNonEmptyString(dict[key]), `${locale} empty ${key}`)
    }
  }
})

check('zh + en key sets match in i18n.ts', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})

check('all 7 locale JSON files have zero missing or empty keys relative to en', () => {
  const enKeys = Object.keys(en)
  for (const locale of FILE_LOCALES) {
    const dict = packs[locale]
    const missing = enKeys.filter((key) => !(key in dict))
    const invalid = enKeys.filter((key) => !isNonEmptyString(dict[key]))
    assert.deepEqual(missing, [], `${locale} missing keys: ${missing.slice(0, 5).join(', ')}`)
    assert.deepEqual(invalid, [], `${locale} empty/non-string keys: ${invalid.slice(0, 5).join(', ')}`)
  }
})

check('NEG: the missing-code predicate rejects a dropped mapping', () => {
  const broken = { ...packs.ja }
  delete broken[errorKey('E_FETCH_NETWORK')]
  const missing = sharedCodes.map(errorKey).filter((key) => !isNonEmptyString(broken[key]))
  assert.deepEqual(missing, ['chat.err.E_FETCH_NETWORK'])
})

check('NEG: the empty-value predicate rejects a blank translation', () => {
  const broken = { ...packs.ar, [errorKey('E_KB_TIMEOUT')]: '   ' }
  const invalid = Object.keys(en).filter((key) => !isNonEmptyString(broken[key]))
  assert.ok(invalid.includes('chat.err.E_KB_TIMEOUT'))
})

// Sanity: the directory really is the 7 shipped packs above (a deleted file must fail loudly).
const jsonFiles = readdirSync(localesDir).filter((f) => f.endsWith('.json')).sort()
assert.deepEqual(jsonFiles, FILE_LOCALES.map((code) => `${code}.json`).sort())

console.log(`\n${pass} passed`)
