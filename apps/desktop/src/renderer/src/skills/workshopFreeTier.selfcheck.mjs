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
 *   (c) 'workshop.freeNotice' is absent from i18n.ts and all seven built-in locale dictionaries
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

const localesDir = join(APPDESK, 'src', 'renderer', 'src', 'i18n', 'locales')
const packs = readdirSync(localesDir).filter((d) => d.endsWith('.json') && existsSync(join(localesDir, d)))
assert.ok(packs.length === 7, `expected 7 built-in locale dictionaries, got ${packs.length}`)
for (const file of packs) {
  const raw = readFileSync(join(localesDir, file), 'utf8')
  assert.equal(raw.includes('workshop.freeNotice'), false, `${file} must not carry workshop.freeNotice`)
  const dict = JSON.parse(raw)
  assert.equal('workshop.freeNotice' in dict, false, `${file} still carries workshop.freeNotice`)
}

console.log(`PASS: free-tier banner removed from WorkshopList, i18n and ${packs.length} built-in locale dictionaries; upload path untouched`)
