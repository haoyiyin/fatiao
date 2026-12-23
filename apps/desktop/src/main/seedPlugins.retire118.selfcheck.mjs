#!/usr/bin/env node
/**
 * seedPlugins.retire118 selfcheck — upgrade/data-preservation gate for issue #118.
 *
 * Booting against a legacy dataRoot that still has the retired `memory` and
 * `automation` packs must:
 *   - tombstone both slugs and make listPlugins return zero rows for them;
 *   - park the legacy memory pack files (plugin.json/backend.js/extension.js)
 *     aside in `memory.retired*` while leaving `memory/data/` IN PLACE and
 *     byte-for-byte intact so the default bot's memories stay readable;
 *   - park the automation pack directory aside;
 *   - never touch `<dataRoot>/bots/<botId>/memory` or `<dataRoot>/pluginJobs.json`;
 *   - be idempotent on a second pass (`parked === 0`, data untouched).
 *
 * Run: node --import tsx apps/desktop/src/main/seedPlugins.retire118.selfcheck.mjs
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsHooks } from '../../scripts/selfcheckHarness.mjs'

installTsHooks()

const HERE = dirname(fileURLToPath(import.meta.url))
const { RETIRED_BUNDLED_SLUGS, retireBundledSlugs } = await import(
  pathToFileURL(join(HERE, 'seedPlugins.ts')).href
)
const { listPlugins } = await import(pathToFileURL(join(HERE, 'pluginsStore.ts')).href)
const { listHostBotMemory } = await import(pathToFileURL(join(HERE, 'memory', 'index.ts')).href)
const { configureHostAutomation, listPluginJobs } = await import(
  pathToFileURL(join(HERE, 'automation', 'index.ts')).href
)

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const dr = mkdtempSync(join(tmpdir(), 'fatiao-retire118-'))
try {
  check("RETIRED_BUNDLED_SLUGS includes 'memory'", RETIRED_BUNDLED_SLUGS.has('memory'))
  check("RETIRED_BUNDLED_SLUGS includes 'automation'", RETIRED_BUNDLED_SLUGS.has('automation'))

  const pluginsRoot = join(dr, 'agent', 'plugins')
  const memoryDir = join(pluginsRoot, 'memory')
  const memoryDataDir = join(memoryDir, 'data')
  const automationDir = join(pluginsRoot, 'automation')
  mkdirSync(memoryDataDir, { recursive: true })
  mkdirSync(automationDir, { recursive: true })

  writeFileSync(
    join(memoryDir, 'plugin.json'),
    JSON.stringify({ id: 'memory', name: 'Memory', version: '1.0.0', api: 2 }),
    'utf8',
  )
  writeFileSync(join(memoryDir, 'backend.js'), 'export function register() {}\n', 'utf8')
  writeFileSync(join(memoryDir, 'extension.js'), 'export function createExtensions() {}\n', 'utf8')
  const memoryFiles = {
    'MEMORY.md': 'default bot memory § keep this exactly\n',
    'USER.md': 'user facts § keep this too\n',
    'FAILURE.md': 'failure notes § and this\n',
  }
  for (const [name, content] of Object.entries(memoryFiles)) {
    writeFileSync(join(memoryDataDir, name), content, 'utf8')
  }

  const botAMemoryDir = join(dr, 'bots', 'bot-a', 'memory')
  mkdirSync(botAMemoryDir, { recursive: true })
  const botAMemory = 'bot a private memory § untouched\n'
  writeFileSync(join(botAMemoryDir, 'MEMORY.md'), botAMemory, 'utf8')

  writeFileSync(
    join(automationDir, 'plugin.json'),
    JSON.stringify({ id: 'automation', name: 'Automation', version: '1.0.0', api: 2 }),
    'utf8',
  )
  writeFileSync(join(automationDir, 'backend.js'), 'export function register() {}\n', 'utf8')

  const jobsText = JSON.stringify(
    {
      version: 1,
      items: [
        {
          id: 'pj_legacy_default',
          kind: 'agent',
          pluginSlug: 'automation',
          targetSession: 'main',
          goal: 'legacy default row',
          permissionMode: { approvals: 'skip' },
          schedule: { kind: 'interval', intervalMs: 60_000 },
          enabled: true,
          lastRunAt: null,
          lastStatus: null,
          runs: [],
        },
        {
          id: 'pj_bot_a',
          kind: 'agent',
          pluginSlug: 'automation',
          botId: 'bot-a',
          targetSession: 'new',
          goal: 'bot-a row',
          permissionMode: { approvals: 'skip' },
          schedule: { kind: 'daily', dailyAt: '09:30' },
          enabled: false,
          lastRunAt: null,
          lastStatus: null,
          runs: [],
        },
      ],
    },
    null,
    2,
  )
  const jobsFile = join(dr, 'pluginJobs.json')
  writeFileSync(jobsFile, jobsText, 'utf8')

  const parked = retireBundledSlugs(dr)
  check('first retire pass parks both legacy packs', parked === 2, `parked=${parked}`)

  const namesAfter = readdirSync(pluginsRoot)
  const tomb = JSON.parse(readFileSync(join(pluginsRoot, 'uninstalled.json'), 'utf8'))
  check('memory is tombstoned', tomb.includes('memory'))
  check('automation is tombstoned', tomb.includes('automation'))

  const rows = listPlugins(dr)
  check('listPlugins has zero rows for memory', !rows.some((r) => r.slug === 'memory' || r.id === 'memory'))
  check('listPlugins has zero rows for automation', !rows.some((r) => r.slug === 'automation' || r.id === 'automation'))

  const memoryAside = namesAfter.find((n) => n.startsWith('memory.retired'))
  check('memory aliases files are parked in memory.retired*', typeof memoryAside === 'string', namesAfter.join(','))
  const asideDir = memoryAside ? join(pluginsRoot, memoryAside) : ''
  check(
    'memory plugin.json/backend.js/extension.js moved into the aside',
    !!asideDir &&
      existsSync(join(asideDir, 'plugin.json')) &&
      existsSync(join(asideDir, 'backend.js')) &&
      existsSync(join(asideDir, 'extension.js')),
  )
  check(
    'memory legacy files are gone from the live dir',
    !existsSync(join(memoryDir, 'plugin.json')) &&
      !existsSync(join(memoryDir, 'backend.js')) &&
      !existsSync(join(memoryDir, 'extension.js')),
  )
  check(
    'memory data dir stayed IN PLACE and byte-identical',
    Object.entries(memoryFiles).every(
      ([name, content]) =>
        existsSync(join(memoryDataDir, name)) && readFileSync(join(memoryDataDir, name), 'utf8') === content,
    ),
  )
  const defaultList = listHostBotMemory(dr, 'default')
  check(
    'listHostBotMemory(default) still reads the legacy partition',
    defaultList.entries.some((e) => e.content.includes('keep this exactly')) &&
      defaultList.entries.some((e) => e.content.includes('keep this too')),
    JSON.stringify(defaultList.counts),
  )

  const automationAside = namesAfter.find((n) => n.startsWith('automation.retired'))
  check('automation dir is parked aside', !existsSync(automationDir) && typeof automationAside === 'string', namesAfter.join(','))
  check(
    'automation plugin.json/backend.js moved into the aside',
    typeof automationAside === 'string' &&
      existsSync(join(pluginsRoot, automationAside, 'plugin.json')) &&
      existsSync(join(pluginsRoot, automationAside, 'backend.js')),
  )

  check(
    'bots/bot-a/memory remains intact byte-for-byte',
    readFileSync(join(botAMemoryDir, 'MEMORY.md'), 'utf8') === botAMemory,
  )
  const botAList = listHostBotMemory(dr, 'bot-a')
  check(
    'listHostBotMemory(bot-a) still reads the bot partition',
    botAList.entries.some((e) => e.content.includes('bot a private memory')),
  )

  check('pluginJobs.json remains intact byte-for-byte', readFileSync(jobsFile, 'utf8') === jobsText)
  configureHostAutomation({ dataRoot: dr, hostCall: async () => undefined })
  const jobsDefault = listPluginJobs('default')
  const jobsBotA = listPluginJobs('bot-a')
  check(
    'both default (no botId) and bot-a rows still load via listPluginJobs',
    jobsDefault.length === 1 &&
      jobsDefault[0].id === 'pj_legacy_default' &&
      jobsDefault[0].botId === 'default' &&
      jobsBotA.length === 1 &&
      jobsBotA[0].id === 'pj_bot_a' &&
      jobsBotA[0].botId === 'bot-a',
    JSON.stringify({ d: jobsDefault.map((j) => j.id), b: jobsBotA.map((j) => j.id) }),
  )

  const parked2 = retireBundledSlugs(dr)
  check('second retire pass is an idempotent no-op (parked === 0)', parked2 === 0, `parked=${parked2}`)
  check(
    'second pass never touches memory data',
    Object.entries(memoryFiles).every(
      ([name, content]) => readFileSync(join(memoryDataDir, name), 'utf8') === content,
    ),
  )
  check('second pass never touches bot-a memory or pluginJobs', readFileSync(join(botAMemoryDir, 'MEMORY.md'), 'utf8') === botAMemory && readFileSync(jobsFile, 'utf8') === jobsText)
} finally {
  rmSync(dr, { recursive: true, force: true })
}

console.log(`\nseedPlugins.retire118.selfcheck: ${failed === 0 ? 'PASSED' : `FAILED (${failed})`}`)
if (failed > 0) process.exit(1)
