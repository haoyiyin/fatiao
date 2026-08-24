#!/usr/bin/env node
/**
 * hostLocaleParity selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/hostLocaleParity.selfcheck.mjs
 *
 * Proves the user-authored `locale-ja` pack (its own slug, no host hardcodes)
 * translates host chrome EXACTLY like the shipped zh/en dicts, via the live
 * W3 path: brick 'i18n' gate + renderer MESSAGE_KEYS whitelist +
 * unprefixed registerLocaleStrings.
 *
 * Reads the REAL renderer i18n.ts (MESSAGE_KEYS + zh/en dicts) and the REAL
 * pluginManifest (isReservedPluginSlug / parsePluginManifest), plus the
 * shipped pack files under resources/plugins/locale-ja.
 *
 * Checks (per slice W4):
 *   (a) every ja key ∈ MESSAGE_KEYS  (only real host keys)
 *   (b) every ja key has zh AND en value (both shipped locales present)
 *   (c) W3 unprefixed registration → t('ja', key) returns the pack value
 *   (d) no hardcoded `ja` dict in i18n.ts  (host has no cheat)
 *   (e) 'locale-ja' manifest passes isReservedPluginSlug = false (user-loadable)
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { join as joinPath } from 'node:path'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const HERE = fileURLToPath(new URL('.', import.meta.url))
const packDir = joinPath(HERE, '..', '..', '..', 'resources', 'plugins', 'locale-ja')
const i18nPath = joinPath(HERE, '..', '..', 'renderer', 'src', 'i18n', 'i18n.ts')

const { MESSAGE_KEYS, registerLocaleStrings, resetLocaleOverlays, listLocales, t } = await import(
  '../../renderer/src/i18n/i18n.ts'
)
const { isReservedPluginSlug, parsePluginManifest } = await import('../pluginManifest.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── load shipped pack ──
const manifest = JSON.parse(readFileSync(joinPath(packDir, 'plugin.json'), 'utf8'))
const hostLocales = JSON.parse(readFileSync(joinPath(packDir, 'hostLocales.json'), 'utf8'))
const jaPack = hostLocales.ja
const jaKeys = Object.keys(jaPack)
const locales = Object.keys(hostLocales)

check("pack top-level locale is exactly ['ja']", JSON.stringify(locales) === '["ja"]')

// ── parse shipped renderer dicts (zh source of truth, en mirror) ──
const i18nSrc = readFileSync(i18nPath, 'utf8')
function extractObj(startMarker) {
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) throw new Error('not found: ' + startMarker)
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

let a = 0
let b = 0
let phBad = 0
for (const k of jaKeys) {
  if (MESSAGE_KEYS.has(k)) a++
  if (typeof zh[k] === 'string' && typeof en[k] === 'string') b++
  // placeholders must match zh exactly (no token invented/dropped)
  const jt = JSON.stringify([...jaPack[k].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
  const zt = JSON.stringify([...zh[k].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
  if (jt !== zt) {
    phBad++
    console.log(`      placeholder drift at ${k}: ja=${jt} zh=${zt}`)
  }
}
check(`(a) every ja key ∈ MESSAGE_KEYS (${a}/${jaKeys.length})`, a === jaKeys.length)
check(`(b) every ja key has zh AND en value (${b}/${jaKeys.length})`, b === jaKeys.length)
check('(b) placeholder tokens match zh verbatim (no drift)', phBad === 0)

// ── (c) W3 path: MESSAGE_KEYS whitelist + unprefixed registerLocaleStrings ──
resetLocaleOverlays()
const filtered = {}
for (const k of jaKeys) if (MESSAGE_KEYS.has(k)) filtered[k] = jaPack[k]
check('(c) MESSAGE_KEYS whitelist keeps all ja keys (no unknown dropped)', Object.keys(filtered).length === jaKeys.length)
registerLocaleStrings('ja', filtered)
check("listLocales includes overlay 'ja'", listLocales().includes('ja'))
let cOk = 0
for (const k of jaKeys) if (t('ja', k) === jaPack[k]) cOk++
check(`(c) t('ja', key) returns pack value for every key (${cOk}/${jaKeys.length})`, cOk === jaKeys.length)
resetLocaleOverlays(['ja'])

// ── (d) no-cheat: host has no hardcoded `ja` dict ──
check("no hardcoded `const ja` dict in i18n.ts", !/\bconst\s+ja\s*[:=]/.test(i18nSrc))
check("no `ja: Record<MessageKey` dict in i18n.ts", !/ja\s*:\s*Record<MessageKey/.test(i18nSrc))
check(
  "baseline listLocales = ['zh','en'] (no built-in ja)",
  JSON.stringify(listLocales()) === JSON.stringify(['zh', 'en']),
)

// ── (e) user-loadable slug ──
check("manifest id === 'locale-ja'", manifest.id === 'locale-ja')
check("isReservedPluginSlug('locale-ja') === false", isReservedPluginSlug('locale-ja') === false)
let parsed = false
try {
  parsePluginManifest(manifest)
  parsed = true
} catch {
  parsed = false
}
check('manifest is schema-valid (parsePluginManifest)', parsed)
check("manifest bricks include 'i18n' (W3 brick gate)", (manifest.bricks ?? []).includes('i18n'))

console.log(`\nlocale-ja coverage: ${jaKeys.length} tier-1 host keys`)
console.log(failed === 0 ? 'PASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
