#!/usr/bin/env node
/**
 * workshopFreeTier selfcheck — run:
 *   node apps/desktop/src/renderer/src/skills/workshopFreeTier.selfcheck.mjs
 *
 * The retired full-version/free-tier Market banner must stay gone while the
 * offline state and upload path remain intact.
 *
 * Guards:
 *   (a) WorkshopList does NOT reference freeNotice / workshop.freeNotice
 *   (b) WorkshopList keeps the workshop.steamOffline message
 *   (c) 'workshop.freeNotice' is absent from i18n.ts and all seven locale packs
 *   (d) subscribe is NOT disabled for free users (upload is still allowed)
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APPDESK = join(HERE, '..', '..', '..', '..')
const listSrc = readFileSync(join(HERE, 'WorkshopList.tsx'), 'utf8')
const i18nSrc = readFileSync(join(HERE, '..', 'i18n', 'i18n.ts'), 'utf8')

assert.equal(listSrc.includes('freeNotice'), false, 'WorkshopList must not reference freeNotice')
assert.equal(
  listSrc.includes('workshop.freeNotice'),
  false,
  'WorkshopList must not reference workshop.freeNotice',
)
assert.ok(listSrc.includes("'workshop.steamOffline'"), 'offline Market copy stays rendered')
assert.equal(
  /disabled=\{[^}]*freeTier/.test(listSrc),
  false,
  'subscribe must stay clickable for free users (upload is still allowed)',
)

assert.equal(i18nSrc.includes('workshop.freeNotice'), false, 'i18n.ts must not carry workshop.freeNotice')

const packsDir = join(APPDESK, 'resources', 'plugins')
const packs = readdirSync(packsDir).filter((d) => d.startsWith('locale-') && existsSync(join(packsDir, d, 'hostLocales.json')))
assert.ok(packs.length === 7, `expected 7 locale packs, got ${packs.length}`)
for (const slug of packs) {
  const raw = readFileSync(join(packsDir, slug, 'hostLocales.json'), 'utf8')
  assert.equal(raw.includes('workshop.freeNotice'), false, `${slug}/hostLocales.json must not carry workshop.freeNotice`)
  const json = JSON.parse(raw)
  for (const [code, dict] of Object.entries(json)) {
    assert.equal('workshop.freeNotice' in dict, false, `${slug}/${code} still carries workshop.freeNotice`)
  }
}

console.log(`PASS: free-tier banner removed from WorkshopList, i18n and ${packs.length} locale packs; upload path untouched`)
