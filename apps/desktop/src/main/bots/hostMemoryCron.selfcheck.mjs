// hostMemoryCron.selfcheck.mjs — #266 gate for the host-owned Memory/Schedule.
//
// Proves four things the lane can regress independently:
//   (1) the retired UI packs never reach the rail/plugin list;
//   (2) per-bot memory add/list/remove uses the pack store and keeps `default`
//       on the legacy `agent/plugins/memory/data` partition;
//   (3) per-bot cron list/update/remove preserves the legacy no-`botId` row as
//       `default` and refuses another bot's job;
//   (4) BotConfigView has NO create form and drives `bots:*` host IPC.
//
// Run: node --import tsx apps/desktop/src/main/bots/hostMemoryCron.selfcheck.mjs

import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(dirname(dirname(HERE))) // apps/desktop
const REPO = dirname(dirname(ROOT))
const PACKS = join(ROOT, 'resources', 'plugins')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    fail += 1
    console.log(`FAIL  ${name}`)
    console.log(`      ${err instanceof Error ? err.message : String(err)}`)
  }
}

const read = (path) => readFileSync(path, 'utf8')
const viewSrc = read(join(HERE, '..', '..', 'renderer', 'src', 'bots', 'BotConfigView.tsx'))

// ── (1) retired UI packs are host capabilities, not rail/pack rows ──────────
{
  for (const slug of ['memory', 'automation']) {
    await check(`${slug}: manifest declares no ui brick and no shell pin`, () => {
      const manifest = JSON.parse(read(join(PACKS, slug, 'plugin.json')))
      assert.ok(!Array.isArray(manifest.bricks) || !manifest.bricks.includes('ui'), `${slug} still declares bricks:ui`)
      assert.equal(manifest.pins ?? null, null, `${slug} still pins a chrome seat`)
    })
  }

  const fixture = mkdtempSync(join(tmpdir(), 'fatiao-hostmc-ui-'))
  try {
    const put = (slug, manifest, client) => {
      const dir = join(fixture, 'agent', 'plugins', slug)
      mkdirSync(join(dir, 'ui'), { recursive: true })
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
      writeFileSync(join(dir, 'ui', 'client.js'), client)
    }
    for (const slug of ['memory', 'automation']) {
      put(slug, JSON.parse(read(join(PACKS, slug, 'plugin.json'))), read(join(PACKS, slug, 'ui', 'client.js')))
      if (existsSync(join(PACKS, slug, 'tools.json'))) {
        copyFileSync(join(PACKS, slug, 'tools.json'), join(fixture, 'agent', 'plugins', slug, 'tools.json'))
      }
    }
    put(
      'weather',
      { id: 'weather', name: 'Weather', version: '1.0.0', api: 2, bricks: ['ui'] },
      "return (ctx) => { ctx.slots.register({ name: 'conversation.input.dock', id: 'weather' }, () => null); return () => {} }",
    )

    const { listEnabledPluginUi } = await import('../pluginsStore.ts')
    const { listAllPlugins } = await import('../pluginHost/registry.ts')

    await check('listEnabledPluginUi drops memory/automation but keeps an ordinary UI pack', () => {
      const slugs = listEnabledPluginUi(fixture).map((row) => row.slug)
      assert.ok(!slugs.includes('memory'), 'memory UI would load again')
      assert.ok(!slugs.includes('automation'), 'automation UI would load again')
      assert.ok(slugs.includes('weather'), 'filter is over-broad: weather disappeared')
    })

    await check('plugins:list (listAllPlugins) hides memory/automation from Marketplace + bot tabs', () => {
      const slugs = listAllPlugins(fixture).map((row) => row.slug)
      assert.ok(!slugs.includes('memory'))
      assert.ok(!slugs.includes('automation'))
      assert.ok(slugs.includes('weather'))
    })
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

// ── (2)+(3) per-bot stores, including legacy `default` rows ─────────────────
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-hostmc-'))
const legacyMemoryDir = join(dataRoot, 'agent', 'plugins', 'memory', 'data')
const packRoot = join(dataRoot, 'agent', 'plugins', 'memory')
mkdirSync(legacyMemoryDir, { recursive: true })
// The host loader expects the installable pack beside the data dir.
for (const file of ['memoryStore.js', 'contentScanner.js', 'memoryDb.js', 'memoryIndex.js']) {
  if (existsSync(join(PACKS, 'memory', file))) copyFileSync(join(PACKS, 'memory', file), join(packRoot, file))
}

let automationDispose = null
try {
  // Real pack stores, no Electron.
  const memoryStore = await import(pathToFileURL(join(PACKS, 'memory', 'memoryStore.js')).href)
  const memoryDir = (botId) => memoryStore.memoryDirForBot(dataRoot, botId, legacyMemoryDir)

  const automation = await import(pathToFileURL(join(PACKS, 'automation', 'backend.js')).href)
  const services = new Map()
  automationDispose = automation.register({
    slug: 'automation',
    registerService: (name, fn) => services.set(name, fn),
    registerTool: () => {},
    onLifecycle: () => {},
    host: { call: async () => ({}) },
  })
  services.get('setDataRoot')({ root: dataRoot })

  // Legacy job: created as `default`, then rewritten WITHOUT botId — exactly what
  // a pre-#250 `pluginJobs.json` row looks like.
  services.get('upsertPluginJob')({
    kind: 'agent',
    pluginSlug: 'automation',
    botId: 'default',
    targetSession: 'main',
    goal: 'legacy daily note',
    schedule: { kind: 'daily', dailyAt: '08:15' },
    enabled: true,
    permissionMode: { approvals: 'skip' },
  })
  services.get('upsertPluginJob')({
    kind: 'agent',
    pluginSlug: 'automation',
    botId: 'bot_b',
    targetSession: 'new',
    goal: 'bot b job',
    schedule: { kind: 'daily', dailyAt: '10:00' },
    enabled: true,
    permissionMode: { approvals: 'skip' },
  })
  const jobsPath = join(dataRoot, 'pluginJobs.json')
  const jobs = JSON.parse(read(jobsPath))
  const legacy = jobs.items.find((row) => row.goal === 'legacy daily note')
  delete legacy.botId
  writeFileSync(jobsPath, JSON.stringify(jobs, null, 2))

  // Views normalize a missing botId to `default` — the same rule `cronJobView` owns.
  const cronView = (raw) =>
    raw && typeof raw === 'object'
      ? {
          ...raw,
          botId: typeof raw.botId === 'string' && raw.botId ? raw.botId : 'default',
          enabled: raw.enabled === true,
        }
      : raw

  const deps = {
    memory: {
      list: async (root, botId) => memoryStore.listMemoryEntries(memoryStore.memoryDirForBot(root, botId, legacyMemoryDir)),
      add: async (root, botId, target, content) => {
        const result = memoryStore.addMemoryEntry(memoryStore.memoryDirForBot(root, botId, legacyMemoryDir), target, content, {
          metadata: { created: new Date().toISOString() },
        })
        if (result.ok === false) throw new Error(result.message ?? result.reason ?? 'memory entry refused')
        return { counts: memoryStore.listMemoryEntries(memoryStore.memoryDirForBot(root, botId, legacyMemoryDir)).counts }
      },
      remove: async (root, botId, target, content) =>
        memoryStore.removeMemoryEntry(memoryStore.memoryDirForBot(root, botId, legacyMemoryDir), target, content),
    },
    cron: {
      list: async (botId) => services.get('listPluginJobs')({ botId }).map(cronView),
      get: async (id) => cronView(services.get('getPluginJob')({ id })),
      update: async (id, patch) => cronView(services.get('patchPluginJob')({ id, patch })),
      remove: async (id) => services.get('removePluginJob')({ id }) === true,
    },
  }

  const host = await import('./hostMemoryCron.ts')

  await check('memory: default bot lists the legacy agent/plugins/memory/data entry', async () => {
    memoryStore.addMemoryEntry(legacyMemoryDir, 'memory', 'legacy default memory')
    const snapshot = await host.listBotMemory(dataRoot, 'default', deps)
    assert.ok(snapshot.entries.some((row) => row.content.includes('legacy default memory')))
    assert.ok(existsSync(join(legacyMemoryDir, 'MEMORY.md')), 'default partition moved off the legacy dir')
  })

  await check('memory: a custom bot gets its own partition (no default bleed)', async () => {
    const before = await host.listBotMemory(dataRoot, 'bot_a', deps)
    assert.equal(before.entries.length, 0, 'bot_a started with default entries')
    await host.addBotMemory(dataRoot, 'bot_a', 'bot a private memory', 'memory', deps)
    const after = await host.listBotMemory(dataRoot, 'bot_a', deps)
    assert.ok(after.entries.some((row) => row.content.includes('bot a private memory')))
    const stillDefault = await host.listBotMemory(dataRoot, 'default', deps)
    assert.ok(!stillDefault.entries.some((row) => row.content.includes('bot a private memory')))
    assert.ok(existsSync(join(dataRoot, 'bots', 'bot_a', 'memory', 'MEMORY.md')))
  })

  await check('memory: remove deletes exactly the addressed bot entry', async () => {
    const bot = await host.listBotMemory(dataRoot, 'bot_a', deps)
    const row = bot.entries.find((entry) => entry.content.includes('bot a private memory'))
    assert.ok(row)
    await host.removeBotMemory(dataRoot, 'bot_a', row.target, row.content, deps)
    const after = await host.listBotMemory(dataRoot, 'bot_a', deps)
    assert.ok(!after.entries.some((entry) => entry.content.includes('bot a private memory')))
    const legacyStill = await host.listBotMemory(dataRoot, 'default', deps)
    assert.ok(legacyStill.entries.some((entry) => entry.content.includes('legacy default memory')))
  })

  await check('cron: legacy row without botId belongs to default; bot_b sees only its own', async () => {
    const def = await host.listBotCron('default', deps)
    const b = await host.listBotCron('bot_b', deps)
    assert.deepEqual(def.map((job) => job.goal), ['legacy daily note'])
    assert.deepEqual(b.map((job) => job.goal), ['bot b job'])
  })

  await check('cron: default can edit the legacy row (goal / dailyAt / target)', async () => {
    const [row] = await host.listBotCron('default', deps)
    const updated = await host.updateBotCron(
      'default',
      row.id,
      { goal: 'edited legacy goal', dailyAt: '07:45', targetSession: 'new' },
      deps,
    )
    assert.equal(updated.goal, 'edited legacy goal')
    assert.equal(updated.targetSession, 'new')
    assert.equal(updated.schedule.dailyAt, '07:45')
    assert.equal(updated.botId, 'default')
  })

  await check('cron: another bot cannot edit or delete this row by id', async () => {
    const [row] = await host.listBotCron('default', deps)
    await assert.rejects(() => host.updateBotCron('bot_b', row.id, { goal: 'hijack' }, deps), /does not belong/)
    await assert.rejects(() => host.removeBotCron('bot_b', row.id, deps), /does not belong/)
    const still = await host.listBotCron('default', deps)
    assert.equal(still.length, 1, 'foreign bot removed/edited the row')
  })

  await check('cron: remove only affects the addressed row', async () => {
    const [row] = await host.listBotCron('default', deps)
    assert.equal(await host.removeBotCron('default', row.id, deps), true)
    assert.deepEqual(await host.listBotCron('default', deps), [])
    assert.deepEqual((await host.listBotCron('bot_b', deps)).map((job) => job.goal), ['bot b job'])
    assert.equal(await host.removeBotCron('default', row.id, deps), false, 'missing id is idempotent')
  })
} finally {
  if (automationDispose) automationDispose()
  rmSync(dataRoot, { recursive: true, force: true })
}

// ── (4) BotConfigView: host IPC only; Schedule has no creation UI ───────────
const noCreate = () => {
  const src = read(join(HERE, '..', '..', 'renderer', 'src', 'bots', 'BotConfigView.tsx'))
  assert.doesNotMatch(src, /bot\.cron\.add'/, 'add-job key is rendered again')
  assert.doesNotMatch(src, /upsertPluginJob/, 'inline create path is back')
  assert.match(src, /window\.api\.bots\.cronUpdate/)
  assert.match(src, /EditOutlined/)
}

await check('BotConfigView has no inline job creation, but edits/deletes existing jobs', noCreate)

await check('BotConfigView uses host IPC, not plugin method names', () => {
  assert.match(viewSrc, /window\.api\.bots\s*\.memoryList\(botId\)/)
  assert.match(viewSrc, /window\.api\.bots\.memoryAdd\(botId, content\)/)
  assert.match(viewSrc, /window\.api\.bots\.memoryRemove\(botId, row\.target, row\.content\)/)
  assert.match(viewSrc, /window\.api\.bots\s*\.cronList\(botId\)/)
  assert.match(viewSrc, /window\.api\.bots\.cronRemove\(botId, id\)/)
  assert.doesNotMatch(viewSrc, /slug:\s*'(?:memory|automation)'/)
})

await check('all six host channels are registered, exposed by preload and typed', () => {
  const ipc = read(join(HERE, 'ipc.ts'))
  const preload = read(join(ROOT, 'src', 'preload', 'index.ts'))
  const env = read(join(ROOT, 'src', 'renderer', 'src', 'env.d.ts'))
  const channels = ['memoryList', 'memoryAdd', 'memoryRemove', 'cronList', 'cronUpdate', 'cronRemove']
  for (const name of channels) {
    assert.match(ipc, new RegExp(`ipcMain\\.handle\\('bots:${name}'`), `bots:${name} not registered`)
    assert.match(preload, new RegExp(`${name}:`), `preload missing bots.${name}`)
    assert.match(env, new RegExp(`${name}:`), `env.d.ts missing bots.${name}`)
  }
})

// ── mutation proofs: the two gates above must go red when the behaviour does ─
const viewPath = join(HERE, '..', '..', 'renderer', 'src', 'bots', 'BotConfigView.tsx')
{
  const original = read(viewPath)
  try {
    writeFileSync(viewPath, original.replace("{t(locale, 'bot.cron.save')}", "{t(locale, 'bot.cron.add')}"))
    let red = false
    try {
      noCreate()
    } catch {
      red = true
    }
    await check('mutation: restoring the Add button turns the no-create gate red', () => assert.equal(red, true))
  } finally {
    writeFileSync(viewPath, original)
  }
}

{
  const original = read(join(HERE, 'hostMemoryCron.ts'))
  const mutatedPath = join(HERE, `hostMemoryCron.mut-${process.pid}.ts`)
  try {
    writeFileSync(
      mutatedPath,
      original.replace('if (patch?.dailyAt !== undefined) {', 'if (false) {'),
    )
    const mutated = await import(pathToFileURL(mutatedPath).href)
    const shipped = await import('./hostMemoryCron.ts')
    const deps = {
      memory: { list: async () => ({ entries: [], counts: {} }), add: async () => ({}), remove: async () => ({}) },
      cron: {
        list: async () => [],
        get: async () => ({ id: 'job', botId: 'default', enabled: true }),
        update: async () => ({ id: 'job', botId: 'default', enabled: true }),
        remove: async () => true,
      },
    }
    await check('mutation: dropping the HH:MM validation turns the update gate red', async () => {
      await assert.rejects(
        () => shipped.updateBotCron('default', 'job', { goal: 'x', dailyAt: '99:99' }, deps),
        /dailyAt/,
        'the shipped module lost its HH:MM gate',
      )
      // The copy with the gate removed accepts the same payload — so the red
      // assertion above is caused by the validation, not by the fake port.
      await mutated.updateBotCron('default', 'job', { goal: 'x', dailyAt: '99:99' }, deps)
    })
  } finally {
    rmSync(mutatedPath, { force: true })
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
