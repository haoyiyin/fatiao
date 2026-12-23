#!/usr/bin/env node
/**
 * seedPlugins.retire117 selfcheck — upgrade/tombstone gate for issue #117.
 *
 * Verifies that booting against a legacy dataRoot that still has the five
 * folded packs (ask / subagent / todo / browser / file):
 *   - parks and tombstones all five (uninstalled.json), never resurrects them,
 *     and listPlugins returns zero rows for them;
 *   - migrates legacy default subagent presets into
 *     bots/default/subagent-presets.json BEFORE parking the subagent pack;
 *   - preserves 100% of todo-state.json / subagents-state.json and never touches
 *     session working directories.
 *
 * Run: node apps/desktop/src/main/seedPlugins.retire117.selfcheck.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsHooks } from '../../scripts/selfcheckHarness.mjs'

installTsHooks()

const HERE = dirname(fileURLToPath(import.meta.url))
const {
  RETIRED_BUNDLED_SLUGS,
  retireBundledSlugs,
} = await import(pathToFileURL(join(HERE, 'seedPlugins.ts')).href)
const { listPlugins } = await import(pathToFileURL(join(HERE, 'pluginsStore.ts')).href)
const { subagentPresetsPath, readSubagentConfig } = await import(
  pathToFileURL(join(HERE, 'agent', 'subagent', 'presets.ts')).href
)

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const FIVE = ['ask', 'subagent', 'todo', 'browser', 'file']
const dr = mkdtempSync(join(tmpdir(), 'fatiao-retire117-'))
try {
  for (const slug of FIVE) {
    check(`RETIRED_BUNDLED_SLUGS includes ${slug}`, RETIRED_BUNDLED_SLUGS.has(slug))
    const dir = join(dr, 'agent', 'plugins', slug)
    mkdirSync(join(dir, 'ui'), { recursive: true })
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({ id: slug, name: slug, nameEn: slug, description: slug, descriptionEn: slug, version: '1.0.0', api: 2, bricks: ['ui'] }),
      'utf8',
    )
    writeFileSync(join(dir, 'ui', 'client.js'), '// legacy pack ui\n', 'utf8')
  }
  // Legacy subagent pack config (default bot presets + max-concurrent).
  const legacyPresets = [{ name: 'reviewer', prompt: 'Review code.' }]
  writeFileSync(
    join(dr, 'agent', 'plugins', 'subagent', 'config.json'),
    JSON.stringify({ 'max-concurrent': 3, presets: JSON.stringify(legacyPresets) }),
    'utf8',
  )
  // Per-session snapshots + subagent work dirs that must never be touched.
  const sessionsMain = join(dr, 'sessions', 'main')
  mkdirSync(join(sessionsMain, 'subagents', 'agent-1'), { recursive: true })
  mkdirSync(join(sessionsMain, 'pi-subagents', 'agent-legacy'), { recursive: true })
  const todoState = JSON.stringify({ tasks: [{ id: 1, subject: 'keep todo', status: 'pending' }], nextId: 2, ts: 123 }, null, 2)
  const subState = JSON.stringify({ agents: [{ id: 'agent-1', name: 'Scout', status: 'running' }], ts: 456 }, null, 2)
  writeFileSync(join(sessionsMain, 'todo-state.json'), todoState, 'utf8')
  writeFileSync(join(sessionsMain, 'subagents-state.json'), subState, 'utf8')
  writeFileSync(join(sessionsMain, 'subagents', 'agent-1', 'tool.log'), 'workdir-data', 'utf8')
  writeFileSync(join(sessionsMain, 'pi-subagents', 'agent-legacy', 'tool.log'), 'legacy-workdir-data', 'utf8')

  const parked = retireBundledSlugs(dr)
  check('all five legacy pack dirs parked', parked === 5, `parked=${parked}`)

  const pluginsRoot = join(dr, 'agent', 'plugins')
  const names = readdirSync(pluginsRoot)
  for (const slug of FIVE) {
    check(`${slug} original dir removed/parked`, !existsSync(join(pluginsRoot, slug)))
    check(
      `${slug} parked aside as .retired*`,
      names.some((n) => n.startsWith(`${slug}.retired`)),
      names.filter((n) => n.startsWith(slug)).join(','),
    )
  }
  const tomb = JSON.parse(readFileSync(join(pluginsRoot, 'uninstalled.json'), 'utf8'))
  for (const slug of FIVE) check(`${slug} tombstoned in uninstalled.json`, tomb.includes(slug))

  // Canonical presets migrated BEFORE parking, legacy config preserved in parked dir.
  check('canonical default subagent presets file exists', existsSync(subagentPresetsPath(dr, 'default')))
  const migrated = readSubagentConfig(dr, 'default')
  check(
    'legacy presets + maxConcurrent fully migrated',
    migrated.maxConcurrent === 3 &&
      migrated.presets.length === 1 &&
      migrated.presets[0].name === 'reviewer' &&
      migrated.presets[0].prompt === 'Review code.',
    JSON.stringify(migrated),
  )
  const parkedSub = names.find((n) => n.startsWith('subagent.retired'))
  check(
    'parked subagent config preserved untouched',
    typeof parkedSub === 'string' &&
      JSON.parse(readFileSync(join(pluginsRoot, parkedSub, 'config.json'), 'utf8'))['max-concurrent'] === 3,
  )

  // Session state and work dirs untouched.
  check('todo-state.json preserved byte-for-byte', readFileSync(join(sessionsMain, 'todo-state.json'), 'utf8') === todoState)
  check('subagents-state.json preserved byte-for-byte', readFileSync(join(sessionsMain, 'subagents-state.json'), 'utf8') === subState)
  check(
    'subagent session work dirs untouched',
    readFileSync(join(sessionsMain, 'subagents', 'agent-1', 'tool.log'), 'utf8') === 'workdir-data' &&
      readFileSync(join(sessionsMain, 'pi-subagents', 'agent-legacy', 'tool.log'), 'utf8') === 'legacy-workdir-data',
  )

  // listPlugins returns zero rows for the five retired slugs, and re-running
  // retirement is an idempotent no-op (no resurrection).
  const rows = listPlugins(dr)
  for (const slug of FIVE) {
    check(`listPlugins has zero rows for ${slug}`, !rows.some((r) => r.slug === slug || r.id === slug))
  }
  check('second retire pass parks nothing', retireBundledSlugs(dr) === 0)
  check(
    'pre-existing packages are not resurrected on second pass',
    FIVE.every((slug) => !existsSync(join(pluginsRoot, slug))),
  )
} finally {
  rmSync(dr, { recursive: true, force: true })
}

console.log(`\nseedPlugins.retire117.selfcheck: ${failed === 0 ? 'PASSED' : `FAILED (${failed})`}`)
if (failed > 0) process.exit(1)
