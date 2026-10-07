#!/usr/bin/env node
/**
 * skillsRetire selfcheck — run:
 *   node apps/desktop/src/main/skillsRetire.selfcheck.mjs
 *
 * Locks the one-shot retirement of factory skills that were removed from the
 * catalog (lane L5: the old-brand `open-slide` slug). A leftover copy from an
 * older install must be DELETED and TOMBSTONED by `retireRemovedFactorySkills`
 * (which routes through `removeSkill`), and the second call must be a no-op.
 * Negative control: the same fixture WITHOUT the retirement call keeps the
 * directory and writes no tombstone.
 */
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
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
const { retireRemovedFactorySkills, readUninstalledSkillSlugs, skillsRoot } = await import(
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

const SLUG = 'open-slide'
const root = mkdtempSync(join(tmpdir(), 'skills-retire-'))
try {
  const skillDir = join(skillsRoot(root), SLUG)
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: open-slide\ndescription: x\n---\nbody\n')

  check('fixture: skill dir exists before retirement', existsSync(join(skillDir, 'SKILL.md')))
  check('fixture: no tombstone before retirement', !readUninstalledSkillSlugs(root).has(SLUG))

  retireRemovedFactorySkills(root)
  check('after retirement: skill dir removed', !existsSync(skillDir))
  check('after retirement: tombstone contains slug', readUninstalledSkillSlugs(root).has(SLUG))

  const uninstalledPath = join(skillsRoot(root), 'uninstalled.json')
  const tombRaw = readFileSync(uninstalledPath, 'utf8')
  check('after retirement: tombstone on disk is JSON array', Array.isArray(JSON.parse(tombRaw)))

  // Idempotent: running again must not throw and must not change the tombstone.
  retireRemovedFactorySkills(root)
  check('idempotent: dir still absent', !existsSync(skillDir))
  check('idempotent: tombstone unchanged', readFileSync(uninstalledPath, 'utf8') === tombRaw)

  // Negative control: without the retirement call nothing happens.
  const control = mkdtempSync(join(tmpdir(), 'skills-retire-control-'))
  try {
    const cDir = join(skillsRoot(control), SLUG)
    mkdirSync(cDir, { recursive: true })
    writeFileSync(join(cDir, 'SKILL.md'), '---\nname: open-slide\ndescription: x\n---\nbody\n')
    check('negative control: no call → dir stays', existsSync(join(cDir, 'SKILL.md')))
    check(
      'negative control: no call → no tombstone',
      !existsSync(join(skillsRoot(control), 'uninstalled.json')),
    )
  } finally {
    rmSync(control, { recursive: true, force: true })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

// ── packaged tree invariant ─────────────────────────────────────────────────
// Regression: after the rename, `resources/skills/open-slide/` kept shipping in
// the repo for a whole milestone (the runtime retirement cleaned user disks, but
// every fresh install got the dead branded skill first). The packaged tree must
// not contain a retired slug at all — and must contain its replacement.
{
  const packagedSkillsRoot = join(here, '..', '..', '..', '..', 'apps', 'desktop', 'resources', 'skills')
  check(`packaged skills tree does not ship the retired '${SLUG}' skill`, !existsSync(join(packagedSkillsRoot, SLUG)))
  check('packaged skills tree ships the replacement fatiao-slides skill', existsSync(join(packagedSkillsRoot, 'fatiao-slides', 'SKILL.md')))
  // Control: the same probe DOES report a present directory, so the assertion
  // above is capable of failing (it would have caught the leftover).
  check('control: probe reports a present skill dir as present', existsSync(join(packagedSkillsRoot, 'fatiao-slides')))
  check('control: probe reports an absent skill dir as absent', !existsSync(join(packagedSkillsRoot, 'no-such-skill-slug-xyz')))
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
if (failed) process.exit(1)
