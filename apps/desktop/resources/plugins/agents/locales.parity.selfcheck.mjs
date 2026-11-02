// agents/locales.parity.selfcheck.mjs — the agents pack ships ONE copy table per
// locale, and every locale carries exactly the same keys.
//
// Run: node apps/desktop/resources/plugins/agents/locales.parity.selfcheck.mjs
//
// Same shape as the automation / knowledge siblings (those two packs each ship a
// flat `locales.json`): every shipped UI locale must exist, must carry the SAME
// key set as `en` (a missing key renders as the raw `plugin.agents.<key>` string
// in the host UI), and the copy must be REAL copy — not the English string, not
// an empty string, not the key itself.
//
// #199 adds a second, code-shaped family: `channel.err.<CODE>`. The telegram
// adapter throws code-bearing rejections (channels/telegram/bots.js) and the
// settings page resolves `channel.err.<CODE>` (ui/client.js errText). A code with
// no copy in a locale therefore shows the backend's Chinese sentence in an
// English/Korean/Arabic UI — which is the defect this gate exists to catch. The
// code list is read from bots.js, so a NEW `fail(…, 'E_X')` cannot ship uncopied.
//
// Mutation contract:
//   * delete one `channel.err.E_BOT_TOKEN` from any locale   → RED by name;
//   * drop a locale's `list.add`                            → RED by name;
//   * set a non-zh locale's value equal to its English one  → RED by name;
//   * add `fail('中文', 'E_NEW_CODE')` to bots.js            → RED by name.
//   * QA-1101 B5: set `zh['nav.title']` back to 养龙虾       → RED by name
//     (“nav.label / page chrome preserved”).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const locales = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))
const botsSrc = readFileSync(join(HERE, 'channels', 'telegram', 'bots.js'), 'utf8')

// The 8 the product ships plus zh-hant — the same list the sibling packs assert.
const SHIPPED = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
const NON_EN = ['ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
/**
 * Locales that must not echo the `zh` table verbatim. `zh-hant` is deliberately
 * NOT here: it is a Chinese locale, so `nav.title` = `page.title` = 代理 matching
 * `zh` is correct copy, not an untranslated leak (QA-1101 B5 aligned the two on
 * purpose — before that the two tables happened to differ word by word, which is
 * the only reason the old loop passed for zh-hant).
 */
const NON_ZH_VOICE = ['en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log(`PASS  ${name}`)
  } catch (error) {
    fail++
    console.log(`FAIL  ${name}  -> ${error.message}`)
  }
}

check('agents locales.json locale set', () => {
  assert.deepEqual(Object.keys(locales).sort(), [...SHIPPED].sort())
})

check('agents non-en key set matches en', () => {
  const expected = Object.keys(locales.en).sort()
  for (const locale of NON_EN) assert.deepEqual(Object.keys(locales[locale]).sort(), expected, locale)
})

check('agents zh key set matches en', () => {
  assert.deepEqual(Object.keys(locales.zh).sort(), Object.keys(locales.en).sort())
})

check('every value is non-empty real copy (not a key, not whitespace)', () => {
  for (const locale of SHIPPED) {
    for (const [key, value] of Object.entries(locales[locale])) {
      assert.equal(typeof value, 'string', `${locale}.${key} is not a string`)
      assert.ok(value.trim().length > 0, `${locale}.${key} is empty`)
      assert.equal(value.startsWith('plugin.agents.'), false, `${locale}.${key} is the raw key`)
      assert.notEqual(value, key, `${locale}.${key} is its own key`)
    }
  }
})

check('non-zh chrome copy is translated, not leftover English', () => {
  for (const locale of NON_EN) {
    for (const key of ['nav.title', 'page.title', 'list.heading', 'list.add', 'list.none', 'list.full']) {
      assert.notEqual(locales[locale][key], locales.en[key], `${locale}.${key} is still English`)
    }
  }
  for (const locale of NON_ZH_VOICE) {
    for (const key of ['nav.title', 'page.title']) {
      assert.notEqual(locales[locale][key], locales.zh[key], `${locale}.${key} is still Chinese`)
    }
  }
})

check('nav.label / page chrome preserved', () => {
  // QA-1101 B5: the zh sidebar entry used to read 养龙虾 (“raise lobsters”) while
  // every other locale said Agents/Agentes/…/代理. It now matches zh-hant.
  assert.equal(locales.zh['nav.title'], '代理')
  assert.equal(locales['zh-hant']['nav.title'], '代理')
  assert.equal(locales.en['nav.title'], 'Agents')
  assert.equal(locales.ja['nav.title'], 'エージェント')
  assert.equal(locales.ar['nav.title'], 'الوكلاء')
  // …and the rest of the zh chrome keeps its voice (only the nav label moved).
  assert.equal(locales.zh['page.title'], '养龙虾')
  assert.equal(locales.zh['list.heading'], '养龙虾')
})

// ── #199: channel.err.<CODE> in EVERY locale, for every code the pack throws ──

const PRODUCED = [...new Set([...botsSrc.matchAll(/fail\([^\n]*?'(E_[A-Z_]+)'/g)].map((m) => m[1]))].sort()

check('bots.js throws at least the four shipped validation codes', () => {
  // Non-vacuous: an empty list would make every check below pass for free.
  assert.deepEqual(PRODUCED, ['E_BOT_LABEL', 'E_BOT_NOT_FOUND', 'E_BOT_TOKEN', 'E_BOT_TOKEN_DUPLICATE'])
})

check('every channel.err.<CODE> bots.js can throw exists in EVERY locale', () => {
  for (const locale of SHIPPED) {
    for (const code of PRODUCED) {
      const key = `channel.err.${code}`
      const value = locales[locale][key]
      assert.equal(typeof value, 'string', `${locale} is missing ${key}`)
      assert.ok(value.trim().length > 0, `${locale}.${key} is empty`)
      assert.notEqual(value, key, `${locale}.${key} is the raw key`)
    }
  }
})

check('channel.err copy is translated per locale (no English / Chinese leak)', () => {
  for (const code of PRODUCED) {
    const key = `channel.err.${code}`
    for (const locale of NON_EN) {
      assert.notEqual(locales[locale][key], locales.en[key], `${locale}.${key} is still English`)
    }
    for (const locale of NON_ZH_VOICE) {
      assert.notEqual(locales[locale][key], locales.zh[key], `${locale}.${key} is still Chinese`)
    }
  }
})

check('the {arg} placeholder survives in the copy that names the record', () => {
  // E_BOT_NOT_FOUND is thrown as `[E_BOT_NOT_FOUND:<id>] …` and the UI substitutes
  // {arg}; a locale that drops the placeholder silently loses the id.
  for (const locale of SHIPPED) {
    assert.match(locales[locale]['channel.err.E_BOT_NOT_FOUND'], /\{arg\}/, locale)
  }
})

check('E_BOT_TOKEN names the token shape in every locale', () => {
  // The one thing the user has to be told is what a token LOOKS like; the
  // example is language-neutral, so it must be present in all nine.
  for (const locale of SHIPPED) {
    assert.match(locales[locale]['channel.err.E_BOT_TOKEN'], /123456789:AA…/, locale)
  }
})

check('no dead channel.err key (every declared code is produced by bots.js)', () => {
  const declared = Object.keys(locales.en)
    .filter((k) => k.startsWith('channel.err.'))
    .map((k) => k.slice('channel.err.'.length))
    .sort()
  assert.deepEqual(declared, PRODUCED, 'a channel.err.* key exists for a code nothing throws')
})

console.log(fail === 0 ? `\nRESULT: ${pass} passed, 0 failed` : `\nRESULT: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
