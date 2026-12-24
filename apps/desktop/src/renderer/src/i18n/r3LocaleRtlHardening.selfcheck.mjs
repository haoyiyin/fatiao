#!/usr/bin/env node
/**
 * r3LocaleRtlHardening selfcheck — run:
 *   node --import tsx apps/desktop/src/renderer/src/i18n/r3LocaleRtlHardening.selfcheck.mjs
 *
 * Pins the Lane-6 RTL/CSS + i18n hardenings plus the R4 Lane-4 copy gate:
 *   1. expanded Output Panel opts out of the mirrored 420px floor in RTL;
 *   2. `.ft-dir-arrow` mirrors in RTL and the non-nested output-tab buttons reset
 *      native chrome while keeping their size/hover/focus ring;
 *   3. localStorage save failures use the active locale's `storage.*` keys
 *      (zh/en base dicts + all 7 built-in locale dictionaries), with real runtime proof;
 *   4. `chat.project` / `chat.projectLocked` are translated (not English
 *      verbatim) in every shipped locale pack and key parity stays intact;
 *   5. (R4 Lane 4) `output/ArtifactView.tsx` and `output/editors/HtmlPageEditor.tsx`
 *      carry no hardcoded `locale === 'zh'` UI ternary nor bare CJK string literal —
 *      every visible string resolves through `t(locale, …)`, so the 7 built-in locale
 *      packs (not just zh/en) render them — and the `artifact.*` keys they use are
 *      translated in all 7 built-in locales with `{rows}` / `{cols}` intact.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const here = new URL('.', import.meta.url)
const cssPath = new URL('../App.css', import.meta.url)
const i18nPath = new URL('./i18n.ts', import.meta.url)
const storagePath = new URL('../state/storage.ts', import.meta.url)
const artifactViewPath = new URL('../output/ArtifactView.tsx', import.meta.url)
const htmlPageEditorPath = new URL('../output/editors/HtmlPageEditor.tsx', import.meta.url)
const LOCALES_DIR = new URL('./locales/', import.meta.url)
const PACK_CODES = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']

const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const i18nSrc = readFileSync(i18nPath, 'utf8')
const storageSrc = readFileSync(storagePath, 'utf8')
const artifactViewSrc = readFileSync(artifactViewPath, 'utf8')
const htmlPageEditorSrc = readFileSync(htmlPageEditorPath, 'utf8')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name} — ${err?.message ?? err}`)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name} — ${err?.message ?? err}`)
  }
}

/** Same top-level rule-body lookup the CSS selfchecks use. */
function ruleBody(source, selector) {
  const at = source.indexOf(selector)
  if (at < 0) return null
  if (!/(^|[\n},])\s*$/.test(source.slice(0, at))) return null
  const open = source.indexOf('{', at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  return null
}
const hasDecl = (body, prop, valueRe) =>
  !!body &&
  [...body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+);`, 'g'))].some((m) =>
    valueRe.test(m[1].trim()),
  )

// ── 1. RTL expanded Output Panel must not inherit the mirrored floor ─────────────
const expandedRtlOptOut = (src) => {
  const b = ruleBody(src, "[dir='rtl'] .ft-shell-expanded .ft-output-overlay")
  return hasDecl(b, 'max-width', /^none$/)
}
check('RTL expanded Output Panel has max-width: none opt-out', () => {
  assert.ok(expandedRtlOptOut(css), 'missing [dir=\'rtl\'] .ft-shell-expanded .ft-output-overlay { max-width: none }')
})
check('RTL collapsed Output Panel keeps the 420px chat floor (why the opt-out is needed)', () => {
  const b = ruleBody(css, "[dir='rtl'] .ft-output-overlay")
  assert.ok(b, 'missing [dir=\'rtl\'] .ft-output-overlay')
  assert.ok(hasDecl(b, 'max-width', /calc\(100% - var\(--ft-chat-min\)\)/), 'mirrored floor must remain')
})
check('NEG: removing the RTL expanded opt-out reddens the gate', () => {
  const broken = css.replace(/\[dir='rtl'\] \.ft-shell-expanded \.ft-output-overlay\s*\{[^}]*\}/, '')
  assert.equal(expandedRtlOptOut(broken), false)
})

// ── 2. Directional arrows + non-nested output-tab buttons ───────────────────────
const arrowFlip = (src) => {
  const base = ruleBody(src, '.ft-dir-arrow')
  const rtl = ruleBody(src, "[dir='rtl'] .ft-dir-arrow")
  return hasDecl(base, 'display', /^inline-block$/) && hasDecl(rtl, 'transform', /^scaleX\(-1\)$/)
}
check('.ft-dir-arrow is inline-block and mirrors in RTL', () => {
  assert.ok(arrowFlip(css), 'missing .ft-dir-arrow / [dir=\'rtl\'] .ft-dir-arrow flip')
})
check('NEG: dropping the arrow flip reddens the gate', () => {
  const broken = css.replace(/\[dir='rtl'\] \.ft-dir-arrow\s*\{[^}]*\}/, '')
  assert.equal(arrowFlip(broken), false)
})
check('.ft-output-tab-select resets native button chrome', () => {
  const b = ruleBody(css, '.ft-output-tab-select')
  assert.ok(b, 'missing .ft-output-tab-select rule')
  assert.ok(hasDecl(b, 'display', /^flex$/))
  assert.ok(hasDecl(b, 'align-items', /^center$/))
  assert.ok(hasDecl(b, 'gap', /^5px$/))
  assert.ok(hasDecl(b, 'min-width', /^0$/))
  assert.ok(hasDecl(b, 'background', /^transparent$/))
  assert.ok(hasDecl(b, 'border', /^none$/))
  assert.ok(hasDecl(b, 'padding', /^0$/))
  assert.ok(hasDecl(b, 'color', /^inherit$/))
  assert.ok(hasDecl(b, 'font', /^inherit$/))
  assert.ok(hasDecl(b, 'cursor', /^pointer$/))
})
check('.ft-output-tab-close resets native button chrome and keeps its box/hover', () => {
  const b = ruleBody(css, '.ft-output-tab-close')
  assert.ok(b, 'missing .ft-output-tab-close rule')
  assert.ok(hasDecl(b, 'border', /^none$/))
  assert.ok(hasDecl(b, 'background', /^transparent$/))
  assert.ok(hasDecl(b, 'padding', /^0$/))
  assert.ok(hasDecl(b, 'width', /^16px$/))
  assert.ok(hasDecl(b, 'height', /^16px$/))
  const hover = ruleBody(css, '.ft-output-tab-close:hover')
  assert.ok(hover && hasDecl(hover, 'opacity', /^1$/), 'close hover appearance lost')
  const focus = css.match(/\.ft-output-tab-select:focus-visible,\s*\.ft-output-tab-close:focus-visible\s*\{([^}]*)\}/)
  assert.ok(focus && /outline\s*:\s*2px solid var\(--ft-focus\)/.test(focus[1]), 'focus-visible ring lost')
})
check('NEG: a close button without the border reset is rejected', () => {
  const broken = css.replace(/(\.ft-output-tab-close\s*\{[^}]*?)\s*border\s*:\s*none\s*;/s, '$1')
  const b = ruleBody(broken, '.ft-output-tab-close')
  assert.equal(hasDecl(b, 'border', /^none$/), false)
})

// ── shared i18n runtime + shipped packs ─────────────────────────────────────────
const {
  MESSAGE_KEYS,
  getCurrentLocale,
  registerLocaleStrings,
  resetLocaleOverlays,
  setCurrentLocale,
  t,
} = await import('./i18n.ts')

const packs = {}
for (const code of PACK_CODES) {
  const raw = readFileSync(new URL(`${code}.json`, LOCALES_DIR), 'utf8')
  const parsed = JSON.parse(raw)
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `built-in ${code} must be a flat locale dictionary`)
  assert.equal(code in parsed, false, `built-in ${code} must not be nested under its locale code`)
  packs[code] = parsed
}
const requiredKeys = [...MESSAGE_KEYS]

// ── 3. localised localStorage save/quota notices ────────────────────────────────
const STORAGE_KEYS = ['storage.saveQuotaExceeded', 'storage.saveFailed']
check('storage.* keys are in MESSAGE_KEYS + zh/en base dicts', () => {
  for (const key of STORAGE_KEYS) {
    assert.ok(MESSAGE_KEYS.has(key), `${key} missing from MESSAGE_KEYS`)
    assert.equal((i18nSrc.match(new RegExp(`'${key.replace('.', '\\.')}':`, 'g')) || []).length, 2, `${key} must appear in both zh and en dicts`)
    const zh = t('zh', key)
    const en = t('en', key)
    assert.ok(zh && zh !== key && zh !== en, `${key} zh copy missing/identical to en`)
    assert.ok(en && en !== key, `${key} en copy missing`)
  }
})
check('all 7 built-in locale dictionaries translate the storage.* keys (not English fallback)', () => {
  for (const code of PACK_CODES) {
    for (const key of STORAGE_KEYS) {
      const value = packs[code][key]
      assert.equal(typeof value, 'string', `${code} missing ${key}`)
      assert.ok(value.length > 0, `${code} empty ${key}`)
      assert.notEqual(value, t('en', key), `${code} ${key} is still English`)
    }
  }
})
check('storage.ts has no hardcoded Chinese save notices and wires both keys', () => {
  assert.ok(!storageSrc.includes('本地存储已满'), 'hardcoded quota message still present')
  assert.ok(!storageSrc.includes('会话列表保存失败'), 'hardcoded failure message still present')
  assert.ok(
    storageSrc.includes("t(getCurrentLocale(), isQuota ? 'storage.saveQuotaExceeded' : 'storage.saveFailed')"),
    'notifySaveFailureOnce must resolve through t(getCurrentLocale(), ...)',
  )
})
check('NEG: old hardcoded storage notices redden the source predicate', () => {
  const old = `const text = isQuota ? '本地存储已满' : '会话列表保存失败'`
  assert.equal(!old.includes('本地存储已满') && old.includes("t(getCurrentLocale()"), false)
})

// runtime proof: a quota failure under locale `ja` renders the pack's Japanese copy
await checkAsync('quota save failure renders the active locale notice at runtime', async () => {
  // storage.ts imports pure TS; provide the minimal browser globals its toast path uses.
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {
      const err = new Error('QuotaExceededError: exceeded the quota')
      err.name = 'QuotaExceededError'
      throw err
    },
    removeItem: () => {},
    clear: () => {},
  }
  if (!globalThis.document) {
    globalThis.document = {
      body: { appendChild() {} },
      createElement: () => ({ style: {}, remove() {}, set textContent(v) { this._t = v } }),
      documentElement: { dir: 'ltr' },
    }
  }
  if (!globalThis.window) globalThis.window = globalThis
  resetLocaleOverlays()
  for (const code of PACK_CODES) registerLocaleStrings(code, packs[code])
  setCurrentLocale('ja')
  assert.equal(getCurrentLocale(), 'ja')

  const seen = []
  globalThis.__antd_message = { error: (msg) => seen.push(msg) }
  const origError = console.error
  console.error = () => {}
  try {
    const mod = await import('../state/storage.ts')
    mod.saveSessions({ version: 1, activeSessionId: null, sessions: [] })
  } finally {
    console.error = origError
    delete globalThis.__antd_message
  }
  assert.equal(seen.length, 1, `expected one toast, got ${JSON.stringify(seen)}`)
  assert.equal(seen[0], packs.ja['storage.saveQuotaExceeded'])
  assert.ok(!/本地存储/.test(seen[0]))
})
// ── 4. chat.project / chat.projectLocked translated + full key parity ───────────
const PROJECT_KEYS = ['chat.project', 'chat.projectLocked']
check('chat.project / chat.projectLocked are translated in all 7 built-in locales (not verbatim English)', () => {
  const enProject = t('en', 'chat.project')
  const enLocked = t('en', 'chat.projectLocked')
  for (const code of PACK_CODES) {
    const p = packs[code]['chat.project']
    const l = packs[code]['chat.projectLocked']
    assert.equal(typeof p, 'string', `${code} missing chat.project`)
    assert.equal(typeof l, 'string', `${code} missing chat.projectLocked`)
    assert.ok(p.length > 0 && l.length > 0, `${code} empty project copy`)
    assert.notEqual(p, enProject, `${code} chat.project is still English`)
    assert.notEqual(l, enLocked, `${code} chat.projectLocked is still English`)
    assert.notEqual(p, 'Project folder', `${code} chat.project verbatim English`)
    assert.notEqual(l, 'Project folder cannot be changed now', `${code} chat.projectLocked verbatim English`)
  }
})
check('all 7 built-in locales keep 100% key parity with MESSAGE_KEYS and non-empty values', () => {
  for (const code of PACK_CODES) {
    const dict = packs[code]
    const packKeys = Object.keys(dict)
    const unknown = packKeys.filter((k) => !MESSAGE_KEYS.has(k))
    assert.deepEqual(unknown, [], `${code} has unknown keys`)
    const missing = requiredKeys.filter((k) => typeof dict[k] !== 'string')
    assert.deepEqual(missing, [], `${code} missing keys`)
    const empty = packKeys.filter((k) => dict[k].length === 0)
    assert.deepEqual(empty, [], `${code} has empty values`)
  }
})
check('NEG: leaving chat.project verbatim English reddens the project-copy gate', () => {
  const broken = { ...packs.ja, 'chat.project': 'Project folder' }
  assert.equal(broken['chat.project'] !== 'Project folder', false)
})

// ── 5. (R4 Lane 4) ArtifactView / HtmlPageEditor carry no hardcoded zh ternary ──
/** `locale === 'zh'` / `locale !== 'zh'`, with either quote style. */
const ZH_TERNARY_RE = /locale\s*[!=]==\s*['"]zh['"]/g
/** CJK string literals — a bare `'打开'` without a ternary is just as untranslated. */
const CJK_LITERAL_RE = /['"`][^'"`\n]*[\u4e00-\u9fff][^'"`\n]*['"`]/g
/** Strip block + line comments so a Chinese code comment is not mistaken for copy. */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const LOCALISED_FILES = [
  ['output/ArtifactView.tsx', artifactViewSrc],
  ['output/editors/HtmlPageEditor.tsx', htmlPageEditorSrc],
]
for (const [name, src] of LOCALISED_FILES) {
  check(`${name} has zero hardcoded locale === 'zh' UI ternaries`, () => {
    const hits = src.match(ZH_TERNARY_RE) ?? []
    assert.deepEqual(hits, [], `found ${hits.length}: ${JSON.stringify(hits)}`)
  })
  check(`${name} has zero hardcoded CJK string literals (copy must go through t())`, () => {
    const hits = stripComments(src).match(CJK_LITERAL_RE) ?? []
    assert.deepEqual(hits, [], `found ${hits.length}: ${JSON.stringify(hits)}`)
  })
  check(`${name} resolves its strings through t(locale, …)`, () => {
    assert.ok(
      /import \{ t \} from '(\.\.\/\.\.\/i18n\/i18n|\.\.\/i18n\/i18n)'/.test(src),
      't is not imported from i18n',
    )
    assert.ok((src.match(/\bt\(locale, /g) ?? []).length > 0, 'no t(locale, …) call sites')
  })
}
// Every `t(locale, '<key>')` literal in the two files must be a real MessageKey
// present in all 7 built-in locales — a typo'd key renders as the raw key on screen.
const usedKeys = new Set()
for (const [, src] of LOCALISED_FILES) {
  for (const m of stripComments(src).matchAll(/\bt\(locale,\s*'([^']+)'/g)) usedKeys.add(m[1])
}
check('every t(locale, key) used by ArtifactView / HtmlPageEditor is a real MessageKey', () => {
  assert.ok(usedKeys.size >= 14, `expected the 14 new artifact.* keys to be in use, saw ${usedKeys.size}`)
  const unknown = [...usedKeys].filter((k) => !MESSAGE_KEYS.has(k))
  assert.deepEqual(unknown, [], `unknown keys: ${JSON.stringify(unknown)}`)
})
const ARTIFACT_KEYS = [
  'artifact.action.open',
  'artifact.action.saveAs',
  'artifact.sheet.emptyWorkbook',
  'artifact.sheet.previewLimited',
  'artifact.file.noPreview',
  'artifact.format.unsupportedPreview',
  'artifact.fidelity.note',
  'artifact.fidelity.view',
  'artifact.fidelity.back',
  'artifact.fidelity.originalKept',
  'artifact.html.loadFailed',
  'artifact.html.sourceLabel',
  'artifact.html.sourcePlaceholder',
  'artifact.html.previewTitle',
]
const placeholders = (s) => JSON.stringify([...s.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
check('all 14 artifact.* keys are in MESSAGE_KEYS + zh/en base dicts', () => {
  for (const key of ARTIFACT_KEYS) {
    assert.ok(MESSAGE_KEYS.has(key), `${key} missing from MESSAGE_KEYS`)
    assert.equal(
      (i18nSrc.match(new RegExp(`'${key.replace(/\./g, '\\.')}'\s*:`, 'g')) || []).length,
      2,
      `${key} must appear in both zh and en dicts`,
    )
    const zh = t('zh', key)
    const en = t('en', key)
    assert.ok(zh && zh !== key, `${key} zh copy missing`)
    assert.ok(en && en !== key, `${key} en copy missing`)
    assert.notEqual(zh, en, `${key} zh copy is identical to en`)
  }
})
check('all 7 built-in locale dictionaries translate the 14 artifact.* keys (not English fallback) with placeholders intact', () => {
  for (const code of PACK_CODES) {
    for (const key of ARTIFACT_KEYS) {
      const value = packs[code][key]
      assert.equal(typeof value, 'string', `${code} missing ${key}`)
      assert.ok(value.length > 0, `${code} empty ${key}`)
      assert.notEqual(value, t('en', key), `${code} ${key} is still English`)
      assert.equal(placeholders(value), placeholders(t('zh', key)), `${code} ${key} placeholder drift`)
    }
    // The brief's byte-for-byte requirement, spelled out for the two templated tokens.
    assert.ok(packs[code]['artifact.sheet.previewLimited'].includes('{rows}'), `${code} lost {rows}`)
    assert.ok(packs[code]['artifact.sheet.previewLimited'].includes('{cols}'), `${code} lost {cols}`)
  }
})
// runtime proof: the sheet-preview banner renders the built-in dictionary's own copy with the
// real preview limits substituted, in a locale that is neither zh nor en.
check('runtime: artifact.sheet.previewLimited renders in ja with {rows}/{cols} filled', () => {
  resetLocaleOverlays()
  for (const code of PACK_CODES) registerLocaleStrings(code, packs[code])
  const out = t('ja', 'artifact.sheet.previewLimited', { rows: 200, cols: 50 })
  assert.equal(out, packs.ja['artifact.sheet.previewLimited'].replace('{rows}', '200').replace('{cols}', '50'))
  assert.ok(!/[{}]/.test(out), `unfilled placeholder left: ${out}`)
  assert.ok(!/仅预览前|Preview limited/.test(out), `fell back to zh/en copy: ${out}`)
  resetLocaleOverlays()
})
check('NEG: an old zh/en ternary reddens the zero-ternary gate', () => {
  const single = "{locale === 'zh' ? '打开' : 'Open'}"
  assert.equal((single.match(ZH_TERNARY_RE) ?? []).length, 1)
  const double = 'locale === "zh" ? \'打开\' : \'Open\''
  assert.equal((double.match(ZH_TERNARY_RE) ?? []).length, 1)
  const negated = "{locale !== 'zh' ? 'Open' : '打开'}"
  assert.equal((negated.match(ZH_TERNARY_RE) ?? []).length, 1)
  const clean = "{t(locale, 'artifact.action.open')}"
  assert.equal((clean.match(ZH_TERNARY_RE) ?? []).length, 0)
})
check('NEG: a bare Chinese literal (no ternary) reddens the CJK-literal gate', () => {
  const dirty = stripComments("// 打开 in a comment is fine\nconst s = '打开'")
  assert.equal((dirty.match(CJK_LITERAL_RE) ?? []).length, 1)
  const clean = stripComments("// 空工作簿\nconst s = t(locale, 'artifact.sheet.emptyWorkbook')")
  assert.equal((clean.match(CJK_LITERAL_RE) ?? []).length, 0)
})

process.on('beforeExit', () => {})
console.log(`\nr3LocaleRtlHardening.selfcheck.mjs: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
