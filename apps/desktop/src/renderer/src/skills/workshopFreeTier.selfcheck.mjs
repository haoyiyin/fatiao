#!/usr/bin/env node
/**
 * workshopFreeTier selfcheck — run:
 *   node apps/desktop/src/renderer/src/skills/workshopFreeTier.selfcheck.mjs
 *
 * Product rule (user decision): the plugin/skill market is a full-version
 * feature. A free (not-owned) build keeps UPLOAD, loses SUBSCRIBE — and the
 * market has to SAY so instead of failing silently on click.
 *
 * Guards:
 *   (a) WorkshopList asks the host for the entitlement verdict (steam:profile)
 *   (b) the banner renders in every list state (offline / empty / loaded)
 *   (c) 'workshop.freeNotice' exists in zh + en and in all seven locale packs
 *   (d) subscribe is NOT disabled for free users (they may still upload)
 *   (e) freeNotice rendered ONLY when entitled === false; null when loading/true
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APPDESK = join(HERE, '..', '..', '..', '..')
const listSrc = readFileSync(join(HERE, 'WorkshopList.tsx'), 'utf8')
const i18nSrc = readFileSync(join(HERE, '..', 'i18n', 'i18n.ts'), 'utf8')

assert.ok(listSrc.includes('{freeNotice}'), 'the market renders the free-tier banner')
const renders = listSrc.match(/\{freeNotice\}/g) ?? []
assert.ok(renders.length >= 4, `banner must render in every list branch (got ${renders.length})`)
assert.ok(listSrc.includes("t(locale, 'workshop.freeNotice')"), 'banner copy is translated')
assert.equal(
  /disabled=\{[^}]*freeTier/.test(listSrc),
  false,
  'subscribe must stay clickable for free users (upload is still allowed)',
)

// #266 — steamProfile probe with entitled cache, freeNotice gated on entitled === false
assert.ok(listSrc.includes('api().steamProfile'), 'WorkshopList probes steamProfile')
assert.ok(listSrc.includes('entitledCache'), 'WorkshopList caches entitled at module scope')
assert.ok(listSrc.includes('entitled === false'), 'freeNotice renders only when entitled === false')

assert.ok(i18nSrc.includes("'workshop.freeNotice'"), 'zh/en dicts carry the key')
const zh = /'workshop\.freeNotice': '([^']+)'/.exec(i18nSrc)
assert.ok(zh && zh[1].includes('正式版'), 'zh copy names the full-version requirement')

const packsDir = join(APPDESK, 'resources', 'plugins')
const packs = readdirSync(packsDir).filter((d) => d.startsWith('locale-') && existsSync(join(packsDir, d, 'hostLocales.json')))
assert.ok(packs.length === 7, `expected 7 locale packs, got ${packs.length}`)
for (const slug of packs) {
  const json = JSON.parse(readFileSync(join(packsDir, slug, 'hostLocales.json'), 'utf8'))
  for (const [code, dict] of Object.entries(json)) {
    assert.ok(dict['workshop.freeNotice'], `${slug}/${code} is missing workshop.freeNotice`)
  }
}

console.log(`PASS: free-tier market banner in ${packs.length} locale packs, upload-path untouched`)
