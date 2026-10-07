#!/usr/bin/env node
/**
 * skillsTombstone selfcheck — run:
 *   node apps/desktop/src/main/skillsTombstone.selfcheck.mjs
 *
 * Locks the tombstone-vs-factory-skill priority fix (macOS upgrade bug: a slug
 * that is BOTH tombstoned and in `FACTORY_SKILLS` was retired by an older build
 * by mistake → the stale tombstone blocked the bundled skill forever).
 *
 * Covers:
 *   1. positive: `uninstalled.json = ["fatiao-slides","open-slide"]` where
 *      `fatiao-slides` is a factory skill → seed installs the whole tree (incl.
 *      `assets/onboarding/getting-started/index.tsx`) and the tombstone is left
 *      with ONLY `open-slide`;
 *   2. idempotent: a second seed clears nothing, rewrites no digest record and
 *      emits no second clear log;
 *   3. a user-uninstalled skill (not in FACTORY_SKILLS) is NOT revived;
 *   4. a retired/unknown slug is NOT revived.
 *
 * Negative control (run by hand, not encoded here — it must go RED then be
 * restored): make the clear condition `true` for any tombstone (drop the
 * `FACTORY_SET.has(slug)` filter) → check 3/4 flip to FAIL.
 *
 * `seedDefaultSkills` takes a `sourceDir` seam, so no real `resources/skills`
 * lookup is needed.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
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
const {
  FACTORY_SKILLS,
  seedDefaultSkills,
  skillsRoot,
  readUninstalledSkillSlugs,
  removeSkill,
} = await import(join(here, 'skillsStore.ts'))

let failed = 0
function check(label, cond) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Bundle fixture with the onboarding asset the workspace upgrade reads. */
function makeBundle() {
  const dir = mkdtempSync(join(tmpdir(), 'skills-tomb-bundle-'))
  const skill = join(dir, 'fatiao-slides')
  mkdirSync(join(skill, 'assets', 'onboarding', 'getting-started'), { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: fatiao-slides\ndescription: slides\n---\nBODY\n')
  writeFileSync(
    join(skill, 'assets', 'onboarding', 'getting-started', 'index.tsx'),
    '// Fatiao onboarding deck\nexport default []\n',
  )
  return dir
}

const bundle = makeBundle()
const root = mkdtempSync(join(tmpdir(), 'skills-tomb-'))
const origInfo = console.info
const infoLogs = []
console.info = (...args) => infoLogs.push(args.join(' '))
// factory entries absent from this fixture warn by design
const origWarn = console.warn
console.warn = () => {}

const asset = join(
  skillsRoot(root),
  'fatiao-slides',
  'assets',
  'onboarding',
  'getting-started',
  'index.tsx',
)
const uninstalledPath = join(skillsRoot(root), 'uninstalled.json')
const recordPath = join(skillsRoot(root), '.factory.json')

try {
  check('fixture: fatiao-slides is a factory skill', FACTORY_SKILLS.includes('fatiao-slides'))

  // ── 1. positive: stale factory tombstone cleared, whole tree seeded ─────────
  mkdirSync(skillsRoot(root), { recursive: true })
  writeFileSync(uninstalledPath, JSON.stringify(['fatiao-slides', 'open-slide']))
  seedDefaultSkills(root, { sourceDir: bundle })

  check('1) fatiao-slides seeded', existsSync(join(skillsRoot(root), 'fatiao-slides', 'SKILL.md')))
  check('1) onboarding asset seeded', existsSync(asset))
  const tomb1 = readUninstalledSkillSlugs(root)
  check('1) cleared from tombstone', !tomb1.has('fatiao-slides'))
  check('1) only open-slide remains', tomb1.size === 1 && tomb1.has('open-slide'))
  check(
    '1) clear logged once, names slug + reason',
    infoLogs.filter((l) => l.includes('fatiao-slides') && l.includes('cleared stale tombstone')).length === 1,
  )
  check('1) retired open-slide not revived', !existsSync(join(skillsRoot(root), 'open-slide')))
  const record1 = JSON.parse(readFileSync(recordPath, 'utf8'))
  check('1) digest recorded', typeof record1['fatiao-slides'] === 'string')

  // ── 2. idempotent: no second clear, no digest rewrite, no second log ────────
  const tombBefore = readFileSync(uninstalledPath, 'utf8')
  const recordBefore = readFileSync(recordPath, 'utf8')
  const recordMtimeBefore = statSync(recordPath).mtimeMs
  const logsBefore = infoLogs.length
  await sleep(20)
  seedDefaultSkills(root, { sourceDir: bundle })
  check('2) tombstone file unchanged', readFileSync(uninstalledPath, 'utf8') === tombBefore)
  check('2) record not rewritten', statSync(recordPath).mtimeMs === recordMtimeBefore)
  check('2) record content unchanged', readFileSync(recordPath, 'utf8') === recordBefore)
  check('2) no repeat clear log', infoLogs.length === logsBefore)
  check('2) asset still present', existsSync(asset))

  // ── 3. user-uninstalled skill (not a factory slug) stays gone ───────────────
  const userSlug = 'my-user-skill'
  const userDir = join(skillsRoot(root), userSlug)
  mkdirSync(userDir, { recursive: true })
  writeFileSync(join(userDir, 'SKILL.md'), '---\nname: my-user-skill\ndescription: mine\n---\nx\n')
  const removed = removeSkill(root, userSlug)
  check('3) user skill removed + tombstoned', removed.removed && readUninstalledSkillSlugs(root).has(userSlug))
  seedDefaultSkills(root, { sourceDir: bundle })
  check('3) user skill NOT revived', !existsSync(userDir))
  check('3) user tombstone kept', readUninstalledSkillSlugs(root).has(userSlug))
} finally {
  console.info = origInfo
  console.warn = origWarn
  rmSync(root, { recursive: true, force: true })
  rmSync(bundle, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
if (failed) process.exit(1)
