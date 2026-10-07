#!/usr/bin/env node
/**
 * skillsSeed selfcheck — run:
 *   node apps/desktop/src/main/skillsSeed.selfcheck.mjs
 *
 * Locks the bundled-skill seed/refresh contract after the `open-slide` →
 * `fatiao-slides` rename:
 *   a) a fresh dataRoot gets the bundled `fatiao-slides`;
 *   b) a stale on-disk copy (recorded digest no longer matches the bundle) is
 *      REPLACED on the next seed;
 *   c) a tombstone for a CURRENT factory skill (stale: an older build retired it
 *      by mistake) is cleared and the skill is re-seeded; a tombstone for a slug
 *      this version no longer ships is kept;
 *   d) the retired old-brand `open-slide` dir is deleted + tombstoned by seed;
 *   e) the old content is PRESERVED while the bundle is unchanged (a user edit
 *      survives until the bundle itself changes);
 * and that `FACTORY_SKILLS` carries `fatiao-slides`, not `open-slide`.
 *
 * `seedDefaultSkills` takes a `sourceDir` seam so no real `resources/skills`
 * lookup is needed.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const { FACTORY_SKILLS, seedDefaultSkills, skillsRoot, readUninstalledSkillSlugs } = await import(
  join(here, 'skillsStore.ts')
)

let failed = 0
function check(label, cond) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

/** Bundle fixture: one factory skill (`fatiao-slides`) whose body we can re-cut. */
function makeBundle(body) {
  const dir = mkdtempSync(join(tmpdir(), 'skills-seed-bundle-'))
  const skill = join(dir, 'fatiao-slides')
  mkdirSync(skill, { recursive: true })
  writeFileSync(
    join(skill, 'SKILL.md'),
    `---\nname: fatiao-slides\ndescription: slides skill\n---\n${body}\n`,
  )
  return dir
}

function destSkill(root) {
  return join(skillsRoot(root), 'fatiao-slides', 'SKILL.md')
}

const recordPath = (root) => join(skillsRoot(root), '.factory.json')

const bundle = makeBundle('BUNDLE_V1')
const root = mkdtempSync(join(tmpdir(), 'skills-seed-'))
const origWarn = console.warn
console.warn = () => {} // FACTORY_SKILLS entries absent from the fixture warn by design
try {
  check('FACTORY_SKILLS has the new slug', FACTORY_SKILLS.includes('fatiao-slides'))
  check('FACTORY_SKILLS dropped the old slug', !FACTORY_SKILLS.includes('open-slide'))

  // ── (a) fresh install seeds it ─────────────────────────────────────────────
  seedDefaultSkills(root, { sourceDir: bundle })
  check('a) fresh: skill dir seeded', existsSync(destSkill(root)))
  check('a) fresh: body is the bundle content', readFileSync(destSkill(root), 'utf8').includes('BUNDLE_V1'))
  const rec1 = JSON.parse(readFileSync(recordPath(root), 'utf8'))
  check('a) fresh: digest recorded', typeof rec1['fatiao-slides'] === 'string' && rec1['fatiao-slides'].length === 64)

  // ── (b) stale on-disk copy gets refreshed ──────────────────────────────────
  writeFileSync(destSkill(root), '---\nname: fatiao-slides\ndescription: x\n---\nOLD_CONTENT\n')
  writeFileSync(recordPath(root), JSON.stringify({ 'fatiao-slides': 'stale-digest' }))
  seedDefaultSkills(root, { sourceDir: bundle })
  check('b) stale: dir replaced with the bundle body', readFileSync(destSkill(root), 'utf8').includes('BUNDLE_V1'))
  check('b) stale: record updated to the new digest', JSON.parse(readFileSync(recordPath(root), 'utf8'))['fatiao-slides'] === rec1['fatiao-slides'])

  // ── (e) unchanged bundle preserves a local edit ────────────────────────────
  writeFileSync(destSkill(root), '---\nname: fatiao-slides\ndescription: x\n---\nUSER_EDIT\n')
  seedDefaultSkills(root, { sourceDir: bundle })
  check('e) unchanged: user edit survives', readFileSync(destSkill(root), 'utf8').includes('USER_EDIT'))

  // ── (c) stale factory tombstone cleared; non-factory tombstone kept ─────────
  rmSync(join(skillsRoot(root), 'fatiao-slides'), { recursive: true, force: true })
  writeFileSync(
    join(skillsRoot(root), 'uninstalled.json'),
    JSON.stringify(['fatiao-slides', 'retired-old-skill']),
  )
  seedDefaultSkills(root, { sourceDir: bundle })
  check('c) stale factory tombstone cleared: re-seeded', existsSync(destSkill(root)))
  const afterC = readUninstalledSkillSlugs(root)
  check('c) cleared factory slug removed from tombstone', !afterC.has('fatiao-slides'))
  check('c) non-factory tombstone kept', afterC.has('retired-old-skill'))

  // ── (d) retired old-brand dir removed + tombstoned ─────────────────────────
  const fresh = mkdtempSync(join(tmpdir(), 'skills-seed-retire-'))
  const oldDir = join(skillsRoot(fresh), 'open-slide')
  mkdirSync(oldDir, { recursive: true })
  writeFileSync(join(oldDir, 'SKILL.md'), '---\nname: open-slide\ndescription: x\n---\nOLD\n')
  seedDefaultSkills(fresh, { sourceDir: bundle })
  check('d) retired: open-slide dir removed', !existsSync(oldDir))
  check('d) retired: open-slide tombstoned', readUninstalledSkillSlugs(fresh).has('open-slide'))
  rmSync(fresh, { recursive: true, force: true })
} finally {
  console.warn = origWarn
  rmSync(root, { recursive: true, force: true })
  rmSync(bundle, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
if (failed) process.exit(1)
