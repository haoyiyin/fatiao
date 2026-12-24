#!/usr/bin/env node
/**
 * hostMemoryUpgrade.selfcheck — host wiring for bot memory upgrade.
 *
 * Run: node --import tsx apps/desktop/src/main/bots/hostMemoryUpgrade.selfcheck.mjs
 * (requires tsx for extensionless TS imports; no registerHooks so the native
 * better-sqlite3 CJS require stays untouched.)
 *
 * Why: the upgraded Memory surface spans host-only seams that no single module
 * test covers:
 *   · the nine new bots:* channels are registered, exposed in preload and typed;
 *   · core-memory edit + structured fact CRUD/history/consolidation stay strictly
 *     per-bot (default vs bot_a vs bot_b);
 *   · MEMORY_TOOL_NAMES in piToolNames matches memory/extension;
 *   · bug #4 removed the retired capabilityEnabled(..., 'memory') gates from
 *     settingsIpc + fileSearch while per-bot path scoping stays intact;
 *   · pluginRuntime forwards botId through completeOnce and bot deletion cancels
 *     consolidation + closes the per-bot WAL before rmSync.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(dirname(dirname(HERE))) // apps/desktop
const REPO = dirname(dirname(ROOT))

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`PASS  ${name}`)
  } catch (err) {
    fail++
    console.log(`FAIL  ${name}`)
    console.log(`      ${err instanceof Error ? err.message : String(err)}`)
  }
}
const read = (rel) => readFileSync(join(REPO, rel), 'utf8')

// ── 1. IPC / preload / env wiring ──────────────────────────────────────────
await check('all nine new bots:* channels are registered, exposed, and typed', () => {
  const ipc = read('apps/desktop/src/main/bots/ipc.ts')
  const preload = read('apps/desktop/src/preload/index.ts')
  const env = read('apps/desktop/src/renderer/src/env.d.ts')
  const names = [
    'memoryUpdate',
    'factsList',
    'factsAdd',
    'factsUpdate',
    'factsForget',
    'factsHistory',
    'memoryConsolidationStatus',
    'memoryConsolidationRun',
    'memorySuggestionResolve',
  ]
  for (const name of names) {
    assert.match(ipc, new RegExp(`ipcMain\\.handle\\('bots:${name}'`), `bots:${name} not registered`)
    assert.match(preload, new RegExp(`${name}:`), `preload missing bots.${name}`)
    assert.match(preload, new RegExp(`ipcRenderer\\.invoke\\('bots:${name}'`), `preload channel typo for ${name}`)
    assert.match(env, new RegExp(`\\b${name}:`), `env.d.ts missing bots.${name}`)
  }
})

await check('new IPC handlers guard sender, validate botId, and emit memory change events', () => {
  const ipc = read('apps/desktop/src/main/bots/ipc.ts')
  for (const name of [
    'memoryUpdate',
    'factsList',
    'factsAdd',
    'factsUpdate',
    'factsForget',
    'factsHistory',
    'memoryConsolidationStatus',
    'memoryConsolidationRun',
    'memorySuggestionResolve',
  ]) {
    const start = ipc.indexOf(`ipcMain.handle('bots:${name}'`)
    assert.ok(start >= 0)
    const chunk = ipc.slice(start, start + 1800)
    assert.match(chunk, /if \(!guard\(e\)\) return guardFailure\(\)/, `${name} lacks sender guard`)
    assert.match(chunk, /safeParse\(params\)/, `${name} lacks zod validation`)
  }
  for (const action of ['bot.memory.update', 'bot.fact.add', 'bot.fact.update', 'bot.fact.forget']) {
    assert.match(ipc, new RegExp(`emitBotChangeEvent\\(\\{[^}]*kind: 'memory'[^}]*action: '${action.replace(/\./g, '\\.')}'`), `missing memory event ${action}`)
  }
  assert.match(ipc, /sanitizeMemoryError/, 'memory IPC errors must be sanitized')
})

// ── 2. MEMORY_TOOL_NAMES parity ────────────────────────────────────────────
await check('MEMORY_TOOL_NAMES parity between piToolNames and memory/extension', async () => {
  const names = await import(pathToFileURL(join(ROOT, 'src/main/agent/piToolNames.ts')).href)
  const ext = await import(pathToFileURL(join(ROOT, 'src/main/memory/extension.ts')).href)
  assert.deepEqual([...names.MEMORY_TOOL_NAMES], [...ext.MEMORY_TOOL_NAMES])
  assert.deepEqual([...names.MEMORY_TOOL_NAMES], [
    'memory',
    'memory_search',
    'session_search',
    'fact_store',
    'fact_feedback',
  ])
  const src = read('apps/desktop/src/main/agent/piToolNames.ts')
  assert.ok(!src.includes('@earendil-works/pi-coding-agent'), 'piToolNames must stay dependency-free')
})

// ── 3. Bug #4: retired capability gate removed ─────────────────────────────
await check('settingsIpc no longer gates agentMemory on capabilityEnabled and fileSearch memory filter is open', () => {
  const settings = read('apps/desktop/src/main/settingsIpc.ts')
  assert.ok(!settings.includes("capabilityEnabled"), 'settingsIpc still imports/calls capabilityEnabled')
  assert.match(settings, /agentMemory:\s*true/)
  const fs = read('apps/desktop/src/main/tools/fileSearch.ts')
  assert.ok(!fs.includes('capabilityEnabled'), 'fileSearch still imports/calls capabilityEnabled')
  assert.match(fs, /function memoryHiddenFilter\(\): \(p: string\) => boolean \{\s*return \(\) => true\s*\}/)
  assert.match(fs, /function isPathAllowedForBot\(/)
})

// ── 4. botId plumbing + hooks lifecycle wiring ─────────────────────────────
await check('pluginRuntime forwards botId into completeOnce; hooks cancels consolidation + closes DB on delete', () => {
  const plugin = read('apps/desktop/src/main/pluginRuntime.ts')
  assert.match(plugin, /const botId = typeof a\.botId === 'string'/)
  assert.match(plugin, /makeRefineCompleteSimple\(undefined, botId\)/)
  const refine = read('apps/desktop/src/main/agent/refineOnceLlm.ts')
  assert.match(refine, /resolveLlmConfig\(\{ dataRoot, override, botId: normalizedBotId \}\)/)
  const hooks = read('apps/desktop/src/main/bots/hooks.ts')
  assert.match(hooks, /cancelBotConsolidation\(botId\)/)
  assert.match(hooks, /closeMemoryDb\(hostMemoryDirForBot\(dataRootFor\(\), botId\)\)/)
  const main = read('apps/desktop/src/main/index.ts')
  assert.match(main, /startConsolidationScheduler\(\{/)
  assert.match(main, /stopConsolidationScheduler\(\)/)
  assert.match(main, /closeMemoryDb\(\)/)
})

// ── 5. End-to-end per-bot CRUD + isolation ─────────────────────────────────
const root = mkdtempSync(join(tmpdir(), 'fatiao-hostmem-upgrade-'))
process.env.FATIAO_DATA_ROOT = root
mkdirSync(join(root, 'agent', 'plugins', 'memory', 'data'), { recursive: true })

let closeMemoryDb = () => {}
try {
  const dbMod = await import(pathToFileURL(join(HERE, '..', 'memory', 'memoryDb.ts')).href)
  const mod = createRequire(import.meta.url)('better-sqlite3')
  const Database = mod?.default ?? mod
  assert.equal(typeof Database, 'function', 'better-sqlite3 is required for this selfcheck')
  dbMod.setMemoryDatabase(Database)
  const host = await import(pathToFileURL(join(HERE, 'hostMemoryCron.ts')).href)
  closeMemoryDb = dbMod.closeMemoryDb

  await check('memory update edits only the addressed bot partition', async () => {
    await host.addBotMemory(root, 'default', 'default original note', 'memory')
    await host.addBotMemory(root, 'bot_a', 'alpha original note', 'memory')
    await host.addBotMemory(root, 'bot_b', 'beta original note', 'memory')
    const res = await host.updateBotMemory(root, 'bot_a', 'memory', 'alpha original note', 'alpha updated note')
    assert.equal(res.replaced, true)
    const a = await host.listBotMemory(root, 'bot_a')
    assert.ok(a.entries.some((e) => e.content.includes('alpha updated note')))
    assert.ok(!a.entries.some((e) => e.content.includes('alpha original note')))
    const d = await host.listBotMemory(root, 'default')
    assert.ok(d.entries.some((e) => e.content.includes('default original note')))
    const b = await host.listBotMemory(root, 'bot_b')
    assert.ok(b.entries.some((e) => e.content.includes('beta original note')))
    assert.ok(!b.entries.some((e) => e.content.includes('alpha')))
  })

  let factAId = 0
  let factBId = 0
  await check('fact add/list/search/correct/end/history/forget stay isolated per bot', async () => {
    const addA = await host.addBotFact(root, 'bot_a', {
      content: 'Alpha uses postgres port 6432 for telemetry',
      category: 'project',
      origin: 'said',
      entities: ['postgres'],
      keywords: ['telemetry'],
    })
    assert.equal(addA.ok, true)
    factAId = addA.fact.id
    const addB = await host.addBotFact(root, 'bot_b', {
      content: 'Beta uses redis port 6380 for caching',
      category: 'tool',
      origin: 'confirmed',
    })
    assert.equal(addB.ok, true)
    factBId = addB.fact.id
    const addD = await host.addBotFact(root, 'default', {
      content: 'Default uses sqlite local storage',
      category: 'general',
      origin: 'unknown',
    })
    assert.equal(addD.ok, true)

    assert.deepEqual((await host.listBotFacts(root, 'bot_a')).map((f) => f.content), ['Alpha uses postgres port 6432 for telemetry'])
    assert.deepEqual((await host.listBotFacts(root, 'bot_b')).map((f) => f.content), ['Beta uses redis port 6380 for caching'])
    assert.deepEqual((await host.listBotFacts(root, 'default')).map((f) => f.content), ['Default uses sqlite local storage'])
    const searchA = await host.listBotFacts(root, 'bot_a', { query: 'postgres' })
    assert.equal(searchA.length, 1)
    assert.equal(searchA[0].id, factAId)
    const searchB = await host.listBotFacts(root, 'bot_b', { query: 'postgres' })
    assert.equal(searchB.length, 0)

    const corrected = await host.updateBotFact(root, 'bot_a', factAId, {
      mode: 'correct',
      content: 'Alpha uses postgres port 6433 for telemetry',
    })
    assert.equal(corrected.ok, true)
    assert.equal(corrected.fact.content, 'Alpha uses postgres port 6433 for telemetry')
    const history = await host.getBotFactHistory(root, 'bot_a', factAId)
    assert.ok(history.length >= 2, `expected history versions, got ${history.length}`)
    assert.equal(history.at(-1).action, 'correct')

    const ended = await host.updateBotFact(root, 'bot_a', factAId, { mode: 'end' })
    assert.equal(ended.ok, true)
    assert.equal(ended.fact.status, 'ended')
    assert.deepEqual((await host.listBotFacts(root, 'bot_a', { status: 'active' })).map((f) => f.id), [])
    assert.equal((await host.listBotFacts(root, 'bot_a', { status: 'all' })).length, 1)

    const forgot = await host.forgetBotFact(root, 'bot_a', factAId)
    assert.equal(forgot.ok, true)
    assert.equal(forgot.forgotten, true)
    assert.equal((await host.listBotFacts(root, 'bot_a', { status: 'all' })).length, 0)
    // bot_b untouched
    assert.equal((await host.listBotFacts(root, 'bot_b', { status: 'all' }))[0].id, factBId)
  })

  await check('consolidation status/run/resolve are per-bot and deterministic without a model', async () => {
    const statusA = await host.getBotConsolidationStatus(root, 'bot_a')
    assert.equal(statusA.botId, 'bot_a')
    assert.ok(Array.isArray(statusA.pendingSuggestions))
    const statusB = await host.getBotConsolidationStatus(root, 'bot_b')
    assert.equal(statusB.botId, 'bot_b')

    // Seed one pending suggestion in bot_a's own DB and one in bot_b's.
    const dirA = hostMemoryDirForBotPath(root, 'bot_a')
    const dirB = hostMemoryDirForBotPath(root, 'bot_b')
    const dbA = dbMod.openMemoryDb(dirA)
    const dbB = dbMod.openMemoryDb(dirB)
    assert.ok(dbA && dbB, 'sqlite database unavailable')
    const now = Date.now()
    const addA2 = await host.addBotFact(root, 'bot_a', {
      content: 'Alpha promotes this insight to core memory',
      origin: 'said',
      category: 'general',
    })
    const insA = dbA.prepare(
      `INSERT INTO memory_suggestions (kind, status, title, summary, payload_json, dedupe_key, score, created_at, resolved_at)
       VALUES ('promote_core', 'pending', 'Promote insight', 'Alpha promotes this insight to core memory', ?, ?, 0.9, ?, NULL)`,
    ).run(JSON.stringify({ factId: addA2.fact.id, target: 'memory', content: 'Alpha promotes this insight to core memory' }), 'dedupe-a', now)
    const sugA = Number(insA.lastInsertRowid)
    const insB = dbB.prepare(
      `INSERT INTO memory_suggestions (kind, status, title, summary, payload_json, dedupe_key, score, created_at, resolved_at)
       VALUES ('memory_pressure', 'pending', 'Beta pressure', 'Beta memory pressure', ?, ?, 0.5, ?, NULL)`,
    ).run(JSON.stringify({ target: 'memory' }), 'dedupe-b', now)
    const sugB = Number(insB.lastInsertRowid)

    const withSugA = await host.getBotConsolidationStatus(root, 'bot_a')
    assert.equal(withSugA.pendingSuggestionCount, 1)
    assert.equal(withSugA.pendingSuggestions[0].id, sugA)
    const withSugB = await host.getBotConsolidationStatus(root, 'bot_b')
    assert.equal(withSugB.pendingSuggestions[0].id, sugB)
    // default has none of their suggestions.
    const statusD = await host.getBotConsolidationStatus(root, 'default')
    assert.equal(statusD.pendingSuggestionCount, 0)

    const resolvedA = await host.resolveBotMemorySuggestion(root, 'bot_a', sugA, 'accept')
    assert.equal(resolvedA.ok, true)
    assert.equal(resolvedA.applied, 'promote_core')
    const resolvedB = await host.resolveBotMemorySuggestion(root, 'bot_b', sugB, 'dismiss')
    assert.equal(resolvedB.ok, true)
    assert.equal(resolvedB.applied, 'dismissed')
    // Cross-bot resolve cannot touch another bot's suggestion (id absent in bot_b).
    const denied = await host.resolveBotMemorySuggestion(root, 'bot_b', 9999, 'dismiss')
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'not_found')

    const runA = await host.runBotConsolidation(root, 'bot_a')
    assert.equal(runA.botId, 'bot_a')
    assert.equal(typeof runA.ok, 'boolean')
    const afterRunA = await host.getBotConsolidationStatus(root, 'bot_a')
    assert.ok(afterRunA.lastRun, 'consolidation run should be recorded')
    const afterRunB = await host.getBotConsolidationStatus(root, 'bot_b')
    assert.equal(afterRunB.lastRun, withSugB.lastRun, 'bot_a consolidation must not touch bot_b run log')
  })

  // ── 6. Hooks: deleteBotSessions cancels consolidation + closes WAL handle ──────
  await check('deleteBotSessions cancels consolidation and closes the bot memory DB before rm', async () => {
    const artifact = await import(pathToFileURL(join(HERE, '..', 'artifact', 'store.ts')).href)
    const sessionStore = await import(pathToFileURL(join(HERE, '..', 'session', 'store.ts')).href)
    artifact.setArtifactDataRoot(root)
    sessionStore.setSessionsDataRoot(root)
    const hooks = await import(pathToFileURL(join(HERE, 'hooks.ts')).href)
    const consolidationSched = await import(pathToFileURL(join(HERE, '..', 'memory', 'consolidationScheduler.ts')).href)
    const victimDir = hostMemoryDirForBotPath(root, 'bot_del')
    mkdirSync(victimDir, { recursive: true })
    const db = dbMod.openMemoryDb(victimDir)
    assert.ok(db, 'could not open victim DB')
    assert.equal(db.open, true)
    await hooks.setBotsDataRoot ? hooks.setBotsDataRoot(() => root) : null
    await hooks.deleteBotSessions('bot_del')
    assert.equal(db.open, false, 'deleteBotSessions did not close the per-bot memory DB handle')
    const res = await consolidationSched.runBotConsolidationNow(root, 'bot_del')
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'cancelled')
  })
} finally {
  try {
    closeMemoryDb()
  } catch {}
  rmSync(root, { recursive: true, force: true })
}

function hostMemoryDirForBotPath(dataRoot, botId) {
  if (botId === 'default') return join(dataRoot, 'agent', 'plugins', 'memory', 'data')
  return join(dataRoot, 'bots', botId, 'memory')
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
