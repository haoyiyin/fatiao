#!/usr/bin/env node
/**
 * seedPlugins.retire119.selfcheck.mjs — #119 pack/shim retirement gate.
 *
 * Run: node --import tsx apps/desktop/src/main/seedPlugins.retire119.selfcheck.mjs
 *
 * Pins:
 *   1. All 24 retired slugs are in RETIRED_BUNDLED_SLUGS and absent from
 *      resources/plugins/ and resources/workshop/catalog.json.
 *   2. Upgrading a temp dataRoot with pre-existing dirs for locale-ja,
 *      provider-openai, provider-github-copilot, three-tone-chime and evolution
 *      parks them as `.retired*`, tombstones them, leaves zero listPlugins rows
 *      for them, and keeps voice-input intact.
 *   3. Zero production source references remain to shell.main.evolution,
 *      done.wav, PROACTIVE_CALLER_SLUG, proactive-prefs-control,
 *      standardProviderTemplate, HARNESS_TOOL_NAMES.
 *   4. registerSkillAuthorTool() bridges skill.author (skill_author API form).
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..')
const REPO = join(DESKTOP, '..', '..')

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

const RETIRED_24 = [
  'locale-ar', 'locale-es', 'locale-ja', 'locale-ko', 'locale-ru', 'locale-vi', 'locale-zh-hant',
  'provider-anthropic', 'provider-azure', 'provider-deepseek', 'provider-google', 'provider-groq',
  'provider-minimax', 'provider-mistral', 'provider-moonshot', 'provider-openai', 'provider-openrouter',
  'provider-qwen', 'provider-xai', 'provider-zai',
  'provider-github-copilot', 'provider-openai-codex',
  'three-tone-chime', 'evolution',
]

const { RETIRED_BUNDLED_SLUGS, retireBundledSlugs } = await import('./seedPlugins.ts')
const { listPlugins } = await import('./pluginsStore.ts')

check('1a all 24 retired slugs are in RETIRED_BUNDLED_SLUGS', () => {
  assert.equal(RETIRED_24.length, 24)
  for (const slug of RETIRED_24) assert.ok(RETIRED_BUNDLED_SLUGS.has(slug), `missing ${slug}`)
})

check('1b none of the 24 retired packs remain in resources/plugins', () => {
  const dir = join(DESKTOP, 'resources', 'plugins')
  for (const slug of RETIRED_24) assert.equal(existsSync(join(dir, slug)), false, `still on disk: ${slug}`)
})

check('1c none of the 24 retired packs remain in catalog.json plugins', () => {
  const cat = JSON.parse(readFileSync(join(DESKTOP, 'resources', 'workshop', 'catalog.json'), 'utf8'))
  for (const slug of RETIRED_24) assert.equal(cat.plugins?.[slug], undefined, `catalog still has ${slug}`)
})

const root = mkdtempSync(join(tmpdir(), 'fatiao-retire119-'))
try {
  const pluginsRoot = join(root, 'agent', 'plugins')
  const writePack = (slug) => {
    const dir = join(pluginsRoot, slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({ id: slug, name: slug, nameEn: slug, version: '1.0.0', api: 2 }),
      'utf8',
    )
    writeFileSync(join(dir, 'marker.txt'), slug, 'utf8')
    return dir
  }
  const samples = ['locale-ja', 'provider-openai', 'provider-github-copilot', 'three-tone-chime', 'evolution']
  const dirs = Object.fromEntries(samples.map((s) => [s, writePack(s)]))
  const voiceDir = writePack('voice-input')

  const parked = retireBundledSlugs(root)
  check('2a retireBundledSlugs parks all five pre-existing retired dirs', () => {
    assert.equal(parked, samples.length)
    for (const slug of samples) {
      assert.equal(existsSync(dirs[slug]), false, `${slug} dir still in place`)
      const asides = readdirSync(pluginsRoot).filter((n) => n.startsWith(`${slug}.retired`))
      assert.equal(asides.length, 1, `${slug} missing .retired aside`)
      assert.equal(readFileSync(join(pluginsRoot, asides[0], 'marker.txt'), 'utf8'), slug)
      assert.ok(statSync(join(pluginsRoot, asides[0])).isDirectory())
    }
  })

  check('2b retire tombstones all retired slugs and removes rows', () => {
    const tomb = JSON.parse(readFileSync(join(pluginsRoot, 'uninstalled.json'), 'utf8'))
    for (const slug of samples) assert.ok(tomb.includes(slug), `not tombstoned: ${slug}`)
    const rows = listPlugins(root)
    for (const slug of samples) assert.equal(rows.some((r) => r.slug === slug), false, `row still listed: ${slug}`)
  })

  check('2c voice-input remains intact and listed', () => {
    assert.ok(existsSync(join(voiceDir, 'plugin.json')))
    const rows = listPlugins(root)
    assert.ok(rows.some((r) => r.slug === 'voice-input'), 'voice-input missing from listPlugins')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

function walkFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue
    const abs = join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(abs, out)
    else if (/\.(ts|tsx|js|json)$/.test(ent.name) && !ent.name.endsWith('.selfcheck.mjs')) out.push(abs)
  }
  return out
}

check('3 zero production source references to retired hardcoding/shim names', () => {
  const needles = [
    'shell.main.evolution',
    'done.wav',
    'PROACTIVE_CALLER_SLUG',
    'proactive-prefs-control',
    'standardProviderTemplate',
    'HARNESS_TOOL_NAMES',
  ]
  const roots = [
    join(DESKTOP, 'src', 'main'),
    join(DESKTOP, 'src', 'preload'),
    join(DESKTOP, 'src', 'renderer'),
    join(DESKTOP, 'resources'),
    join(REPO, 'packages', 'shared', 'src'),
  ]
  const hits = []
  for (const r of roots) {
    if (!existsSync(r)) continue
    for (const file of walkFiles(r)) {
      const text = readFileSync(file, 'utf8')
      for (const n of needles) {
        if (text.includes(n)) hits.push(`${relative(REPO, file)}: ${n}`)
      }
    }
  }
  assert.deepEqual(hits, [], `unexpected references: ${hits.join('; ')}`)
})

const { registerSkillAuthorTool, SKILL_AUTHOR_TOOL_NAME, SKILL_AUTHOR_TOOL } = await import('./tools/index.ts')
const { getTool } = await import('./tools/registry.ts')
const { toApiToolName } = await import('./agent/piToolNames.ts')

check('4 registerSkillAuthorTool bridges skill.author (skill_author API form)', () => {
  registerSkillAuthorTool()
  assert.equal(SKILL_AUTHOR_TOOL_NAME, 'skill.author')
  assert.equal(SKILL_AUTHOR_TOOL.name, 'skill.author')
  assert.equal(getTool('skill.author'), SKILL_AUTHOR_TOOL)
  assert.equal(toApiToolName(SKILL_AUTHOR_TOOL_NAME), 'skill_author')
})

console.log(`\nseedPlugins.retire119: ${passed} passed, ${process.exitCode ? 'failures' : '0 failed'}`)
if (process.exitCode) process.exit(1)
