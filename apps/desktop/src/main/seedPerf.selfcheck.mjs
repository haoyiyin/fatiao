import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'

const origCwd = process.cwd()
const tmpDir = join(tmpdir(), `fatiao-seed-perf-${process.pid}-${Date.now()}`)
const seedRoot = join(tmpDir, 'resources', 'plugins')
const dataRoot = join(tmpDir, 'data')
const freshDataRoot = join(tmpDir, 'fresh-data')
const skillsSourceDir = join(tmpDir, 'skills-bundle')

const { seedBundledPlugins, seedBundledPluginsBoot } = await import('./seedPlugins.ts')
const { FACTORY_SKILLS, seedDefaultSkills, skillsRoot } = await import('./skillsStore.ts')

try {
  mkdirSync(seedRoot, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(freshDataRoot, { recursive: true })

  const smallPack = join(seedRoot, 'small-pack')
  mkdirSync(smallPack, { recursive: true })
  writeFileSync(
    join(smallPack, 'plugin.json'),
    JSON.stringify({ id: 'small-pack', name: 'Small', version: '1.0.0', api: 2, bricks: ['tools'] }),
  )
  writeFileSync(join(smallPack, 'index.js'), 'console.log("small")')

  const knowledgePack = join(seedRoot, 'knowledge')
  mkdirSync(knowledgePack, { recursive: true })
  writeFileSync(
    join(knowledgePack, 'plugin.json'),
    JSON.stringify({ id: 'knowledge', name: 'Knowledge', version: '1.0.0', api: 2, bricks: ['tools'] }),
  )
  writeFileSync(join(knowledgePack, 'knowledge.bin'), 'A'.repeat(131072))

  process.chdir(tmpDir)

  // 1. Sync seed writes .seed-stamps.json for >= 64 KiB file; warm re-run skips re-copy
  seedBundledPlugins(dataRoot)
  const stampsPath = join(dataRoot, 'agent', 'plugins', '.seed-stamps.json')
  assert.ok(existsSync(stampsPath), 'stamps file must exist')
  const stamps = JSON.parse(readFileSync(stampsPath, 'utf-8'))
  assert.equal(stamps.version, 1)
  assert.ok(stamps.files['knowledge/knowledge.bin'], 'large file stamp must be recorded')
  const bigDest = join(dataRoot, 'agent', 'plugins', 'knowledge', 'knowledge.bin')
  const mtimeBefore = statSync(bigDest).mtimeMs
  seedBundledPlugins(dataRoot)
  assert.equal(statSync(bigDest).mtimeMs, mtimeBefore, 'warm re-run must not re-copy unchanged large file')

  // 2. Small file (< 64 KiB) same-size + same-mtime tamper MUST still refresh via CRC32
  const smallDestFile = join(dataRoot, 'agent', 'plugins', 'small-pack', 'index.js')
  const origSmallStat = statSync(smallDestFile)
  writeFileSync(smallDestFile, 'console.log("TAMPR")')
  utimesSync(smallDestFile, origSmallStat.atime, origSmallStat.mtime)
  seedBundledPlugins(dataRoot)
  assert.equal(readFileSync(smallDestFile, 'utf-8'), 'console.log("small")', 'small file tamper must refresh')

  // 3. Missing file in dest MUST trigger refresh
  unlinkSync(bigDest)
  assert.ok(!existsSync(bigDest))
  seedBundledPlugins(dataRoot)
  assert.ok(existsSync(bigDest), 'missing file must be restored on refresh')

  // 4. seedBundledPluginsBoot installs light packs sync & defers heavy knowledge to heavyPromise
  const { heavyPromise } = seedBundledPluginsBoot(freshDataRoot)
  assert.ok(
    existsSync(join(freshDataRoot, 'agent', 'plugins', 'small-pack', 'plugin.json')),
    'light pack must be seeded synchronously',
  )
  assert.ok(
    !existsSync(join(freshDataRoot, 'agent', 'plugins', 'knowledge', 'plugin.json')),
    'heavy pack plugin.json must not be seeded synchronously on cold install',
  )
  await heavyPromise
  assert.ok(
    existsSync(join(freshDataRoot, 'agent', 'plugins', 'knowledge', 'plugin.json')),
    'heavy pack plugin.json must exist after heavyPromise',
  )
  assert.equal(
    statSync(join(freshDataRoot, 'agent', 'plugins', 'knowledge', 'knowledge.bin')).size,
    131072,
    'heavy pack payload must be copied completely',
  )
  const freshStamps = JSON.parse(readFileSync(join(freshDataRoot, 'agent', 'plugins', '.seed-stamps.json'), 'utf-8'))
  assert.ok(freshStamps.files['knowledge/knowledge.bin'], 'heavyPromise must record stamps')

  // 5. seedDefaultSkills oncePerProcess dedupe vs normal re-run
  const sampleSkill = FACTORY_SKILLS[0]
  mkdirSync(join(skillsSourceDir, sampleSkill), { recursive: true })
  writeFileSync(join(skillsSourceDir, sampleSkill, 'SKILL.md'), `---\nname: ${sampleSkill}\n---\nbody\n`)
  seedDefaultSkills(freshDataRoot, { sourceDir: skillsSourceDir, oncePerProcess: true })
  const installedSkillDir = join(skillsRoot(freshDataRoot), sampleSkill)
  assert.ok(existsSync(join(installedSkillDir, 'SKILL.md')), 'first oncePerProcess call must seed')
  rmSync(installedSkillDir, { recursive: true, force: true })
  seedDefaultSkills(freshDataRoot, { sourceDir: skillsSourceDir, oncePerProcess: true })
  assert.ok(!existsSync(join(installedSkillDir, 'SKILL.md')), 'second oncePerProcess call must skip')
  seedDefaultSkills(freshDataRoot, { sourceDir: skillsSourceDir })
  assert.ok(existsSync(join(installedSkillDir, 'SKILL.md')), 'call without oncePerProcess must still re-seed')

  console.log('seedPerf.selfcheck: PASS')
} finally {
  process.chdir(origCwd)
  rmSync(tmpDir, { recursive: true, force: true })
}
