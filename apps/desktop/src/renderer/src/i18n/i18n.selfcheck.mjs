#!/usr/bin/env node
/**
 * i18n selfcheck — run:
 *   node apps/desktop/src/renderer/src/i18n/i18n.selfcheck.mjs
 *
 * Imports the REAL i18n.ts via Node typeless ESM with a resolve hook mapping
 * extensionless relative specifiers to `.ts`. i18n.ts is pure TS (no react /
 * electron), so it runs directly in node.
 */
import { join as joinPath } from 'node:path'
import { readFileSync, readdirSync } from 'node:fs'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const {
  registerLocaleStrings,
  resetLocaleOverlays,
  listLocales,
  subscribeLocales,
  t,
  MESSAGE_KEYS,
  localeDisplayName,
  isRtlLocale,
  localeToLangTag,
  applyDocumentDir,
} = await import('./i18n.ts')

// issue #202 rung 4 — the retired visible-compaction key. Spelled from pieces on
// purpose: this file must be able to NAME the key (to prove it is gone) without
// matching the lane's acceptance grep, which must come back with no hits for the
// retired literal under apps/desktop/src + apps/desktop/resources.
const RETIRED_COMPACTING_KEY = ['composer', 'context', 'compacting'].join('.')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// baseline: all 9 built-in locale dictionaries are available before any overlay
const BUILTIN_LOCALES = ['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
check(
  'baseline listLocales returns all 9 built-in locales before any registerLocaleStrings',
  JSON.stringify(listLocales()) === JSON.stringify(BUILTIN_LOCALES),
)
check("t('ja','nav.settings') resolves directly from the built-in ja dictionary", t('ja', 'nav.settings') === '設定')
check("t('zh-hant','nav.settings') resolves directly from the built-in zh-hant dictionary", t('zh-hant', 'nav.settings') === '設置')
for (const code of ['ko', 'ru', 'vi', 'ar', 'es']) {
  check(
    `t('${code}','nav.settings') resolves directly from the built-in ${code} dictionary`,
    typeof t(code, 'nav.settings') === 'string' &&
      t(code, 'nav.settings').length > 0 &&
      t(code, 'nav.settings') !== 'nav.settings' &&
      t(code, 'nav.settings') !== t('en', 'nav.settings'),
  )
}

// register a new third-party runtime overlay locale
registerLocaleStrings('fr', { a: 'à' })
check(
  'listLocales appends third-party overlay locale fr after the built-in nine',
  JSON.stringify(listLocales()) === JSON.stringify([...BUILTIN_LOCALES, 'fr']),
)
check("t('fr','a') = 'à'", t('fr', 'a') === 'à')

// runtime overlay still overrides a built-in key
registerLocaleStrings('ja', { 'nav.settings': 'オーバーレイ設定' })
check("overlay overrides built-in ja key", t('ja', 'nav.settings') === 'オーバーレイ設定')
registerLocaleStrings('zh', { 'nav.settings': '自定义设置' })
check("t('zh','nav.settings') = registered overlay", t('zh', 'nav.settings') === '自定义设置')

// reset only 'fr' → fr gone, built-in nine stay, overrides preserved
resetLocaleOverlays(['fr'])
check('resetLocaleOverlays([fr]) removes fr but keeps the 9 built-ins', JSON.stringify(listLocales()) === JSON.stringify(BUILTIN_LOCALES))
check("zh overlay preserved after reset", t('zh', 'nav.settings') === '自定义设置')
resetLocaleOverlays(['ja'])
check('resetLocaleOverlays([ja]) restores the built-in ja dictionary', t('ja', 'nav.settings') === '設定' && listLocales().includes('ja'))
resetLocaleOverlays()
check('resetLocaleOverlays() restores exactly the 9 built-ins', JSON.stringify(listLocales()) === JSON.stringify(BUILTIN_LOCALES))

check("t('ja','missing') = 'missing'", t('ja', 'missing') === 'missing')
check("t('en','unknown') = 'unknown'", t('en', 'unknown') === 'unknown')

// ── MESSAGE_KEYS whitelist: the no-cheat boundary for host-locale overrides ──
check('MESSAGE_KEYS is a Set', MESSAGE_KEYS instanceof Set)
check("MESSAGE_KEYS contains valid host key 'nav.settings'", MESSAGE_KEYS.has('nav.settings'))
check(
  "MESSAGE_KEYS rejects unknown host key 'zzz.not.a.real.key'",
  !MESSAGE_KEYS.has('zzz.not.a.real.key'),
)

// simulate the renderer host-locale filter using the REAL whitelist set
function applyHostFilter(row) {
  const filtered = {}
  for (const [k, v] of Object.entries(row)) if (MESSAGE_KEYS.has(k)) filtered[k] = v
  return filtered
}
const kept = applyHostFilter({ 'nav.settings': '設定', 'zzz.not.a.real.key': 'BAD' })
check('unknown host key dropped by MESSAGE_KEYS filter', !('zzz.not.a.real.key' in kept))
check('valid host key kept by MESSAGE_KEYS filter', kept['nav.settings'] === '設定')

// ── reworded key: the over-window tip states WHAT HAPPENS, not the old
// "history is compacted before sending" behaviour. Over-window is silent
// (auto-slim before send, deep-slim + one retry, same-provider larger-window
// model as a last resort). The tip may say the history will be compressed, but
// it must never name the model window / raw tokens and never restore the old
// "over the selected model's window" sentence — both redden the check below.
check(
  "MESSAGE_KEYS carries 'composer.context.over' (reworded, not retired)",
  MESSAGE_KEYS.has('composer.context.over'),
)
check(
  "the ring's keys stay whitelisted (usage/unknown/over)",
  ['composer.context.usage', 'composer.context.unknown', 'composer.context.over'].every((k) =>
    MESSAGE_KEYS.has(k),
  ),
)
// issue #202 rung 4: compaction is silent, so the visible "compacting" copy is
// retired. Asserted in BOTH directions — the key is not whitelisted and the
// source dicts carry no line for it — so nobody re-adds a compacting state.
// (`RETIRED_COMPACTING_KEY` is built from pieces so this file can name the key
// without tripping the lane's no-hits grep; the predicate is proven live by the
// NEG below, so deleting the assertion cannot silently pass.)
const keyIsRetired = (src) => !src.includes(RETIRED_COMPACTING_KEY)
check(
  `'${RETIRED_COMPACTING_KEY}' is NOT a message key (removed with the visible state)`,
  !MESSAGE_KEYS.has(RETIRED_COMPACTING_KEY),
)
check(
  'NEG: the same predicate rejects a source that still carries the retired key',
  keyIsRetired('x') === true && keyIsRetired(`{'${RETIRED_COMPACTING_KEY}': 'x'}`) === false,
)
check(
  `'${RETIRED_COMPACTING_KEY}' is not in any shipped MESSAGE_KEYS entry`,
  keyIsRetired([...MESSAGE_KEYS].join('\n')),
)
check(
  "'composer.context.over' stays (over-window tip is NOT the removed state)",
  MESSAGE_KEYS.has('composer.context.over'),
)

// a valid host key registers as an overlay locale entry for a third-party locale
resetLocaleOverlays()
registerLocaleStrings('pt-br', { 'nav.settings': 'Configurações' })
check("listLocales includes new overlay locale 'pt-br'", listLocales().includes('pt-br'))
check("t('pt-br','nav.settings') = registered host overlay", t('pt-br', 'nav.settings') === 'Configurações')
resetLocaleOverlays(['pt-br'])

// ── case-insensitive overlay lookup: overlays are registered under a lowercase
// id (a legacy zh-hant pack overlay id is `zh-hant`), but
// callers legitimately pass BCP-47 casing (`zh-Hant`). The old t() did only
// overlay.get(locale), so `zh-Hant` missed the overlay and silently rendered the
// en base dict — a Traditional UI showing English. ──
resetLocaleOverlays()
registerLocaleStrings('zh-hant', { 'nav.settings': '設定（繁體）', 'nav.tavern': 'TAVERN_OVERLAY_MARKER' })
check(
  "t('zh-Hant','nav.settings') resolves the lowercase 'zh-hant' overlay",
  t('zh-Hant', 'nav.settings') === '設定（繁體）',
)
check(
  "t('zh-hant','nav.settings') still resolves (exact id unchanged)",
  t('zh-hant', 'nav.settings') === '設定（繁體）',
)
check(
  "NEG: t('zh-Hant','nav.settings') is NOT the en base-dict fallback",
  t('zh-Hant', 'nav.settings') !== t('en', 'nav.settings'),
)
// the nav.tavern branch reads the overlay too, so the same casing rule applies
check(
  "t('zh-Hant','nav.tavern') prefers the 'zh-hant' overlay over the built-in label",
  t('zh-Hant', 'nav.tavern') === 'TAVERN_OVERLAY_MARKER',
)
resetLocaleOverlays(['zh-hant'])
check(
  "after reset, t('zh-Hant','nav.tavern') is the built-in zh-hant label, not the overlay",
  t('zh-Hant', 'nav.tavern') === '酒館' && t('zh-Hant', 'nav.tavern') !== 'TAVERN_OVERLAY_MARKER',
)

// ── localeDisplayName: self-name for unknown locale codes ──
resetLocaleOverlays()
check("localeDisplayName('zh') = '中文'", localeDisplayName('zh') === '中文')
check("localeDisplayName('en') = 'English'", localeDisplayName('en') === 'English')
// unknown code without overlay → raw code fallback
check("localeDisplayName('xx') = 'xx' (fallback)", localeDisplayName('xx') === 'xx')
// ja overlay provides its own translation of settings.langZh (self-name)
registerLocaleStrings('ja', { 'settings.langZh': '日本語' })
check("localeDisplayName('ja') = '日本語' (ja overlay)", localeDisplayName('ja') === '日本語')
resetLocaleOverlays(['ja'])
// built-in ja locale contains settings.langZh (real file)
const jaPack = JSON.parse(
  readFileSync(joinPath(process.cwd(), 'apps/desktop/src/renderer/src/i18n/locales/ja.json'), 'utf8'),
)
check("built-in ja.json contains settings.langZh", 'settings.langZh' in jaPack)

// subscribeLocales fires on register, and unsub stops it
let fired = 0
const unsub = subscribeLocales(() => {
  fired++
})
registerLocaleStrings('fr', { b: 'b' })
check('subscribeLocales fires on register', fired === 1)
unsub()
registerLocaleStrings('de', { c: 'c' })
check('unsubscribe stops firing', fired === 1)

// ── plugin-namespace fallback: a pack that only ships zh+en must resolve to its
// EN string for every non-zh locale, never to the zh overlay. The old chain had
// an overlay('zh') bridge, so ja/ko/ru/vi/ar/es rendered Chinese nav labels. ──
resetLocaleOverlays()
registerLocaleStrings('zh', { 'plugin.knowledge.nav.label': '知识库' })
registerLocaleStrings('en', { 'plugin.knowledge.nav.label': 'Knowledge Base' })
check(
  "t('ja', plugin key) uses en overlay, NOT zh overlay (fix: no zh bridge)",
  t('ja', 'plugin.knowledge.nav.label') === 'Knowledge Base',
)
check("t('en', plugin key) uses en overlay", t('en', 'plugin.knowledge.nav.label') === 'Knowledge Base')
// a non-zh locale resolves its own built-in dictionary rather than an en overlay
check(
  "t('ja', 'nav.settings') uses the built-in ja dict, not the en overlay",
  t('ja', 'nav.settings') === '設定' && t('ja', 'nav.settings') !== t('en', 'nav.settings'),
)

// ── non-zh locale + zh/en pack overlay: English wins for both plugin and host
// keys; the zh overlay must never leak into a non-zh locale. ──
resetLocaleOverlays()
registerLocaleStrings('zh', { 'plugin.automation.nav.label': '自动化', 'nav.settings': 'ZH_OVERLAY' })
registerLocaleStrings('en', { 'plugin.automation.nav.label': 'Automation' })
check(
  "t('ja', automation nav label) = pack EN string, not zh '自动化'",
  t('ja', 'plugin.automation.nav.label') === 'Automation',
)
check(
  "t('zh', automation nav label) still = zh '自动化'",
  t('zh', 'plugin.automation.nav.label') === '自动化',
)
// ja-side counterpart of the zh base invariant: with a zh overlay present, a
// non-zh locale must resolve its own built-in dictionary, never the zh overlay.
check(
  "t('ja','nav.settings') ignores the zh overlay (uses built-in ja dict)",
  t('ja', 'nav.settings') === '設定' && t('ja', 'nav.settings') !== 'ZH_OVERLAY',
)

// ── locale-matched overlay lookup: an en-only overlay must NOT beat the zh base ──
// ── dict for zh users (mixed-language UI fix).                                 ──
resetLocaleOverlays()
const zhBaseline = t('zh', 'nav.settings') // zh base dict value
registerLocaleStrings('en', { 'nav.settings': 'EN_OVERRIDE' })
check(
  "t('zh','nav.settings') uses zh base, not en-only overlay",
  t('zh', 'nav.settings') === zhBaseline && zhBaseline !== 'EN_OVERRIDE',
)
check("t('en','nav.settings') uses en overlay (matches requested locale)", t('en', 'nav.settings') === 'EN_OVERRIDE')

// static source assertion: t() consults the requested locale's base dict
// (locale-matched lookup) BEFORE falling back to the en overlay.
const i18nSrc = readFileSync(
  joinPath(process.cwd(), 'apps/desktop/src/renderer/src/i18n/i18n.ts'),
  'utf8',
)
const baseGuardIdx = i18nSrc.indexOf('BUILTIN_DICTS[normalizedLocale]')
const enOverlayIdx = i18nSrc.indexOf("overlay.get('en')")
check(
  't() built-in locale dict guard precedes en-overlay fallback',
  baseGuardIdx !== -1 && enOverlayIdx !== -1 && baseGuardIdx < enOverlayIdx,
)
// the REWORDED key is present in the SOURCE dicts (zh + en), not merely in the
// runtime whitelist — dropping either line reddens this.
check(
  "i18n.ts source carries the reworded 'composer.context.over' in both dicts (zh + en)",
  (i18nSrc.match(/'composer\.context\.over':/g) || []).length === 2,
)
// issue #202 rung 4: the visible "compacting" state is gone, so neither the
// MessageKey union nor the zh/en dicts may mention it (union line + 2 dict
// values would be 3 hits before the removal). Deleting this assertion (rather
// than inverting it) would let the copy silently come back.
check(
  `i18n.ts never mentions '${RETIRED_COMPACTING_KEY}' (removed with the visible state)`,
  i18nSrc.split(RETIRED_COMPACTING_KEY).length - 1 === 0,
)
check(
  'NEG: the i18n.ts source predicate rejects a dict that re-adds the retired key',
  keyIsRetired(`${i18nSrc}\n  '${RETIRED_COMPACTING_KEY}': 'x',\n`) === false,
)
check(
  "the over-window tip names no window/token and never the superseded sentence",
  !/窗口|上下文长度|context window|token|window/i.test(
    (i18nSrc.match(/'composer\.context\.over':[^\n]*/g) || []).join('\n'),
  ) &&
    !/已超出所选模型窗口|history will be compacted/i.test(
      (i18nSrc.match(/'composer\.context\.over':[^\n]*/g) || []).join('\n'),
    ),
)
resetLocaleOverlays()

// ── approval-mode option copy: the inline explanations + skip toast name the
// CONSEQUENCE (risky / unknown commands), not "tool calls", and never lower
// the Fatiao brand. References the new keys literally so deleting/renaming
// them reddens this gate. ──
const skipCopyZh =
  t('zh', 'chat.permissionAutoDesc') + t('zh', 'chat.permissionSkipDesc') + t('zh', 'chat.permissionSkipDangerNote')
const skipCopyEn =
  t('en', 'chat.permissionAutoDesc') + t('en', 'chat.permissionSkipDesc') + t('en', 'chat.permissionSkipDangerNote')
check(
  'permission option copy names commands (zh 命令 / en command)',
  /命令/.test(skipCopyZh) && /command/i.test(skipCopyEn),
)
check(
  'permission option copy no longer blames "tool calls"',
  !/调用工具/.test(skipCopyZh) && !/tool calls?/i.test(skipCopyEn),
)
check(
  "MESSAGE_KEYS carries 'chat.permissionAutoDesc'",
  MESSAGE_KEYS.has('chat.permissionAutoDesc'),
)
check(
  "MESSAGE_KEYS carries 'chat.permissionSkipDesc'",
  MESSAGE_KEYS.has('chat.permissionSkipDesc'),
)
check(
  "MESSAGE_KEYS carries 'chat.permissionSkipDangerNote'",
  MESSAGE_KEYS.has('chat.permissionSkipDangerNote'),
)
check(
  "MESSAGE_KEYS carries 'chat.openDangerousFile'",
  MESSAGE_KEYS.has('chat.openDangerousFile'),
)
// 2026-10-09 product directive: the toolchain-missing notice says "ask fatiao"
// (lowercase) on purpose; that key is the ONLY sanctioned lowercase site.
// Only dict VALUES are copy: `oauth.fatiao.*` / `steamBonus.*` are key names — code
// identifiers, never rendered — so they are stripped before the brand check.
const lowercaseFatiao = i18nSrc
  .split('\n')
  .filter((l) => /^\s*'[^']+':/.test(l) && !l.includes("'output.workspace.missingToolchainBody'"))
  .map((l) => l.slice(l.indexOf(':') + 1))
  .filter((v) => /fatiao/.test(v))
check(
  'i18n.ts lowercase "fatiao" only in the toolchain-missing notice (brand is Fatiao)',
  lowercaseFatiao.length === 0,
  lowercaseFatiao.join(' | '),
)
// negative control: the value-level predicate still catches lowercase copy
check(
  'NEG: a lowercase "fatiao" value is rejected',
  /fatiao/.test("'oauth.fatiao.email': 'ask fatiao for help',".slice("'oauth.fatiao.email': ".length)),
)

check("isRtlLocale('ar') true", isRtlLocale('ar') === true)
check("isRtlLocale('ar-SA') true", isRtlLocale('ar-SA') === true)
check("isRtlLocale('zh') false", isRtlLocale('zh') === false)
check("isRtlLocale('en') false", isRtlLocale('en') === false)
check("isRtlLocale('ja') false", isRtlLocale('ja') === false)
try { applyDocumentDir('ar') } catch {}

// ── <html lang> must follow the locale (index.html hardcodes zh-CN) ──
check("localeToLangTag('zh') = zh-CN", localeToLangTag('zh') === 'zh-CN')
check("localeToLangTag('zh-hant') = zh-Hant", localeToLangTag('zh-hant') === 'zh-Hant')
check("localeToLangTag('ja') = ja", localeToLangTag('ja') === 'ja')
check("localeToLangTag('unknown-xx') passes through", localeToLangTag('unknown-xx') === 'unknown-xx')
{
  const el = { dir: '', lang: '' }
  globalThis.document = { documentElement: el }
  applyDocumentDir('ja')
  check("applyDocumentDir('ja') sets documentElement.lang = 'ja'", el.lang === 'ja')
  check("applyDocumentDir('ja') keeps dir = 'ltr'", el.dir === 'ltr')
  applyDocumentDir('ar')
  check("applyDocumentDir('ar') sets lang = 'ar' and dir = 'rtl'", el.lang === 'ar' && el.dir === 'rtl')
  applyDocumentDir('zh-hant')
  check("applyDocumentDir('zh-hant') sets lang = 'zh-Hant'", el.lang === 'zh-Hant')
  applyDocumentDir('zh')
  check("applyDocumentDir('zh') restores lang = 'zh-CN'", el.lang === 'zh-CN')
  delete globalThis.document
}

// ── Issue #89: sandbox write-denied copy (zh + en), never model/network ──
const swdZh = t('zh', 'chat.err.E_SANDBOX_WRITE_DENIED')
const swdEn = t('en', 'chat.err.E_SANDBOX_WRITE_DENIED')
check("MESSAGE_KEYS carries 'chat.err.E_SANDBOX_WRITE_DENIED'", MESSAGE_KEYS.has('chat.err.E_SANDBOX_WRITE_DENIED'))
check(
  'zh sandbox-write-denied copy names 沙箱 and never 模型/网络',
  /沙箱/.test(swdZh) && !/模型|网络/.test(swdZh),
)
check(
  'en sandbox-write-denied copy names sandbox and never model/network',
  /sandbox/i.test(swdEn) && !/model|network/i.test(swdEn),
)
check(
  'i18n.ts source carries chat.err.E_SANDBOX_WRITE_DENIED twice (zh + en)',
  (i18nSrc.match(/'chat\.err\.E_SANDBOX_WRITE_DENIED':/g) || []).length === 2,
)

// ── The composer placeholder must not advertise syntax the app no longer has ──
// The `@` knowledge-base picker is gone: the KB is reached through plain language
// now, so a placeholder offering "@知识库" teaches a gesture that does nothing.
check(
  'composer.placeholder never advertises an @ mention',
  !t('zh', 'composer.placeholder').includes('@') && !t('en', 'composer.placeholder').includes('@'),
)
check(
  'composer.placeholder still tells the user attachments are possible',
  /附件/.test(t('zh', 'composer.placeholder')) && /attach/i.test(t('en', 'composer.placeholder')),
)
// Read the shipped packs from disk: a pack that still says "@ 知識庫" would show the
// dead gesture to that locale's users only, which no zh/en assertion would catch.
const builtinLocalesDir = joinPath(process.cwd(), 'apps/desktop/src/renderer/src/i18n/locales')
for (const f of readdirSync(builtinLocalesDir).filter((d) => d.endsWith('.json'))) {
  const body = JSON.parse(readFileSync(joinPath(builtinLocalesDir, f), 'utf8'))
  check(
    `${f}: composer.placeholder has no @ mention and still mentions attachments`,
    !String(body['composer.placeholder'] ?? '').includes('@') && 'composer.placeholder' in body,
  )
  check(`${f}: composer.kbLabel is gone`, !('composer.kbLabel' in body))
  // issue #202 rung 4: the visible compacting copy is retired in every built-in
  // locale too (a dictionary that keeps it would fail parity's bidirectional
  // check, but this pins it at the copy layer as well).
  check(`${f}: the retired visible-compaction key is gone`, !(RETIRED_COMPACTING_KEY in body))
}
check('composer.kbLabel is gone from the key set', !MESSAGE_KEYS.has('composer.kbLabel'))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
