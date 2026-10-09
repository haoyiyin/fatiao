#!/usr/bin/env node
/**
 * hostLocaleParity selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/hostLocaleParity.selfcheck.mjs
 *
 * Proves every user-authored `locale-*` pack (its own slug, no host hardcodes)
 * translates host chrome EXACTLY like the shipped zh/en dicts, via the live
 * W3 path: brick 'i18n' gate + renderer MESSAGE_KEYS whitelist +
 * unprefixed registerLocaleStrings.
 *
 * Reads the REAL renderer i18n.ts (MESSAGE_KEYS + zh/en dicts) and the REAL
 * pluginManifest (slugCollides / parsePluginManifest), plus the shipped pack
 * files under resources/plugins/locale-<code>.
 *
 * Checks (per slice W4):
 *   (a) every pack key ∈ MESSAGE_KEYS  (only real host keys)
 *   (b) every pack key has zh AND en value (both shipped locales present)
 *   (c) W3 unprefixed registration → t('code', key) returns the pack value
 *   (d) no hardcoded `const <code>` dict in i18n.ts  (host has no cheat)
 *   (e) 'locale-<code>' is a bundled seed slug (claimable when no active dir)
 *   (f) BIDIRECTIONAL parity: every zh key (MESSAGE_KEYS ∩ zh dict) exists in
 *       the pack with a non-empty value and placeholder tokens matching zh.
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
const resourcesDir = joinPath(HERE, '..', '..', '..', 'resources', 'plugins')
const i18nPath = joinPath(HERE, '..', '..', 'renderer', 'src', 'i18n', 'i18n.ts')

const { MESSAGE_KEYS, registerLocaleStrings, resetLocaleOverlays, listLocales, t } = await import(
  '../../renderer/src/i18n/i18n.ts'
)
const { slugCollides, parsePluginManifest } = await import('../pluginManifest.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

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

// every host key that must be present in each pack (MESSAGE_KEYS ∩ zh dict)
const requiredKeys = [...MESSAGE_KEYS].filter((k) => typeof zh[k] === 'string')

const PACKS = ['es', 'ja', 'ko', 'ru', 'vi', 'zh-hant', 'ar']

// ── REWORDED host key — KEPT (so every pack must carry it), but never again
// the old "history is compacted before sending" sentence. The copy is asserted
// jargon-free here because the 7 shipped packs carry it in their own language.
const REWORDED_KEYS = ['composer.context.over']
check(
  `reworded host key(s) present in the zh/en source dicts (${REWORDED_KEYS.join(', ')})`,
  REWORDED_KEYS.every((k) => MESSAGE_KEYS.has(k) && typeof zh[k] === 'string' && typeof en[k] === 'string'),
)
check(
  `reworded host key copies name no window/token and never the superseded sentence (zh + en)`,
  REWORDED_KEYS.every((k) =>
    [zh[k], en[k]].every(
      (s) =>
        typeof s === 'string' &&
        !/窗口|上下文长度|context window|token|window/i.test(s) &&
        !/已超出所选模型窗口|history will be compacted/i.test(s),
    ),
  ),
)

// ── (d) no-cheat: host has no hardcoded per-locale dict in i18n.ts ──
let hardcoded = 0
for (const code of PACKS) {
  if (new RegExp(`\\bconst\\s+${code}\\s*[:=]`).test(i18nSrc)) hardcoded++
  if (new RegExp(`${code}\\s*:\\s*Record<MessageKey`).test(i18nSrc)) hardcoded++
}
check(`no hardcoded \`const <code>\` / \`<code>: Record<MessageKey\` dict in i18n.ts (0/${PACKS.length} packs)`, hardcoded === 0)
check(
  "baseline listLocales = ['zh','en'] (no built-in per-locale dict)",
  JSON.stringify(listLocales()) === JSON.stringify(['zh', 'en']),
)

for (const code of PACKS) {
  console.log(`\n===== locale-${code} =====`)
  const packDir = joinPath(resourcesDir, 'locale-' + code)

  // ── load shipped pack ──
  const manifest = JSON.parse(readFileSync(joinPath(packDir, 'plugin.json'), 'utf8'))
  const hostLocales = JSON.parse(readFileSync(joinPath(packDir, 'hostLocales.json'), 'utf8'))
  const packObj = hostLocales[code]
  const packKeys = Object.keys(packObj)
  const locales = Object.keys(hostLocales)

  check(
    `(g) reworded key(s) present, free of window/token vocabulary in locale-${code}`,
    REWORDED_KEYS.every(
      (k) =>
        typeof packObj[k] === 'string' &&
        packObj[k].length > 0 &&
        !/窗口|上下文长度|context window|token|window/i.test(packObj[k]),
    ),
  )

  check(`pack top-level locale is exactly ['${code}']`, JSON.stringify(locales) === JSON.stringify([code]))

  // ── forward: every pack key is a real host key, has zh+en, matches placeholders ──
  let a = 0
  let b = 0
  let phBad = 0
  let nonEmptyBad = 0
  for (const k of packKeys) {
    if (MESSAGE_KEYS.has(k)) a++
    if (typeof zh[k] === 'string' && typeof en[k] === 'string') b++
    if (typeof packObj[k] !== 'string' || packObj[k].length === 0) nonEmptyBad++
    // placeholders must match zh exactly (no token invented/dropped)
    const pt = JSON.stringify([...packObj[k].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    const zt = JSON.stringify([...(typeof zh[k] === 'string' ? zh[k] : '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    if (pt !== zt) {
      phBad++
      console.log(`      placeholder drift at ${k}: ${code}=${pt} zh=${zt}`)
    }
  }
  check(`(a) every ${code} key ∈ MESSAGE_KEYS (${a}/${packKeys.length})`, a === packKeys.length)
  check(`(b) every ${code} key has zh AND en value (${b}/${packKeys.length})`, b === packKeys.length)
  check(`(b) placeholder tokens match zh verbatim (no drift)`, phBad === 0)
  check(`(b) every ${code} value is non-empty (${packKeys.length - nonEmptyBad}/${packKeys.length})`, nonEmptyBad === 0)
  // brand capitalization: user-facing copy says "Fatiao", never lowercase
  // "fatiao" — EXCEPT output.workspace.missingToolchainBody ("ask fatiao",
  // product directive 2026-10-09).
  const brandBad = packKeys.filter(
    (k) => k !== 'output.workspace.missingToolchainBody' && /fatiao/.test(packObj[k]),
  )
  check(`(b) no lowercase "fatiao" in ${code} copy (brand is Fatiao)`, brandBad.length === 0)

  // ── (c) W3 path: MESSAGE_KEYS whitelist + unprefixed registerLocaleStrings ──
  resetLocaleOverlays()
  const filtered = {}
  for (const k of packKeys) if (MESSAGE_KEYS.has(k)) filtered[k] = packObj[k]
  check(`(c) MESSAGE_KEYS whitelist keeps all ${code} keys (no unknown dropped)`, Object.keys(filtered).length === packKeys.length)
  registerLocaleStrings(code, filtered)
  check(`listLocales includes overlay '${code}'`, listLocales().includes(code))
  let cOk = 0
  for (const k of packKeys) if (t(code, k) === packObj[k]) cOk++
  check(`(c) t('${code}', key) returns pack value for every key (${cOk}/${packKeys.length})`, cOk === packKeys.length)
  resetLocaleOverlays([code])

  // ── (e) bundled slug is claimable (ordinary asset — no reserved slugs) ──
  check(`manifest id === 'locale-${code}'`, manifest.id === 'locale-' + code)
  check(`'locale-${code}' is claimable when no active dir (bundled packs are ordinary)`, slugCollides('', 'locale-' + code) === false)
  let parsed = false
  try {
    parsePluginManifest(manifest)
    parsed = true
  } catch {
    parsed = false
  }
  check('manifest is schema-valid (parsePluginManifest)', parsed)
  check(`manifest bricks include 'i18n' (W3 brick gate)`, (manifest.bricks ?? []).includes('i18n'))

  // ── (f) reverse: every zh key must exist in the pack ──
  let missing = 0
  let emptyReverse = 0
  let phReverse = 0
  for (const k of requiredKeys) {
    if (typeof packObj[k] !== 'string') {
      missing++
      continue
    }
    if (packObj[k].length === 0) emptyReverse++
    const pt = JSON.stringify([...packObj[k].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    const zt = JSON.stringify([...zh[k].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
    if (pt !== zt) {
      phReverse++
      console.log(`      reverse placeholder drift at ${k}: ${code}=${pt} zh=${zt}`)
    }
  }
  check(`(f) every zh key present in ${code} (${requiredKeys.length - missing}/${requiredKeys.length})`, missing === 0)
  check(`(f) every present ${code} value is non-empty`, emptyReverse === 0)
  check(`(f) reverse placeholder tokens match zh verbatim`, phReverse === 0)

  console.log(`${code} coverage: ${packKeys.length} pack keys / ${requiredKeys.length} required zh keys`)
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
