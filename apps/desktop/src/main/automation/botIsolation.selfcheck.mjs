// automation/botIsolation.selfcheck.mjs — cron jobs belong to exactly ONE bot (#250).
//
// Run: node --import tsx apps/desktop/src/main/automation/botIsolation.selfcheck.mjs
// Ported from resources/plugins/automation/botIsolation.selfcheck.mjs.
//
// WHY: #249 gave every bot its own main chat (`main_<botId>`), model, soul,
// memory and skills. The automation pack's job store was still one global list:
// a scheduled task could not say WHICH bot it belonged to, every fire landed in
// the single `main` chat, and deleting a bot left its cron jobs behind — they
// kept firing into a chat whose owner no longer existed. This gate pins the four
// things that make the isolation real:
//
//   A. legacy rows (no `botId` at all, written by every version before #250)
//      read back as `botId:'default'` / `targetSession:'main'` — zero loss.
//   B. creating under Bot A and Bot B isolates the LISTING by `botId`, and no
//      bot's rows are visible from another's filter.
//   C. a fire targets its own bot: `targetSession:'main'` ⇒ `main_botA`,
//      `targetSession:'new'` ⇒ a fresh `auto_botA_*` id, both with
//      `botId:'botA'` on `ensureSessionDir`/`agentRun`, and the bot's
//      `defaultModel` rides along unless the job overrides it.
//   D. `stopAndRemoveBotJobs('botA')` removes exactly A's rows (default + B keep
//      theirs), and refuses `default` unless `force:true`.
//
// Mutation contract (proved by hand, see the lane report): breaking the fire's
// `jobSessionIdFor`/`botId` routing turns section C red by name; breaking
// `removeBotJobs`'s `job.botId === botId` filter (e.g. always true) turns
// section D red by name — both without touching any other section.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register, fireAgentJob, firePluginJob, removeBotJobs } from './index.ts'

let failures = 0
let passed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-automation-bots-'))
const storePath = join(dataRoot, 'pluginJobs.json')

const services = new Map()
const hostCalls = []
const tools = new Set(['plugin.automation.ping'])
const bridge = {
  slug: 'automation',
  require: async () => {
    throw new Error('not needed')
  },
  registerTool: () => {},
  registerIpcChannel: () => {},
  registerService: (name, fn) => services.set(name, fn),
  registerRetrieval: () => {},
  onLifecycle: () => {},
  host: {
    call: async (name, args) => {
      hostCalls.push({ name, args })
      if (name === 'ensureSessionDir') return { sessionId: args?.sessionId }
      if (name === 'agentRun') return { ok: true }
      if (name === 'getPluginToolDef') return tools.has(args?.name) ? { name: args.name } : undefined
      return undefined
    },
  },
}

const rawRows = () => JSON.parse(readFileSync(storePath, 'utf8')).items
const writeRows = (items) => writeFileSync(storePath, JSON.stringify({ version: 1, items }, null, 2), 'utf8')

try {
  // The pack must look ENABLED for listPluginJobs to keep our rows listed.
  mkdirSync(join(dataRoot, 'agent', 'plugins', 'automation'), { recursive: true })
  // Bot registry: only Bot A declares a default model (the pack reads this file
  // directly — `<dataRoot>/bots/bots.json`, owned by bots/store.ts).
  mkdirSync(join(dataRoot, 'bots'), { recursive: true })
  writeFileSync(
    join(dataRoot, 'bots', 'bots.json'),
    JSON.stringify({
      version: 1,
      bots: [
        { id: 'default', name: 'Fatiao', defaultModel: null, createdAt: 1, updatedAt: 1 },
        {
          id: 'botA',
          name: 'A',
          defaultModel: { providerId: 'provA', modelId: 'modelA' },
          createdAt: 1,
          updatedAt: 1,
        },
        { id: 'botB', name: 'B', defaultModel: null, createdAt: 1, updatedAt: 1 },
      ],
    }),
    'utf8',
  )

  register(bridge)
  await services.get('setDataRoot')({ root: dataRoot })

  // ── A. legacy rows default to `default` / `main`, nothing else changes ────
  {
    writeRows([
      {
        id: 'pj_legacy',
        kind: 'agent',
        pluginSlug: 'automation',
        goal: 'legacy goal',
        permissionMode: { approvals: 'skip' },
        schedule: { kind: 'interval', intervalMs: 60_000 },
        enabled: true,
        lastRunAt: 1,
        lastStatus: null,
        runs: [],
      },
    ])
    const legacy = await services.get('listJobs')({})
    const legacyRow = await services.get('getPluginJob')({ id: 'pj_legacy' })
    check('A1 a legacy row is still listed after load', legacy.length === 1 && legacy[0].id === 'pj_legacy', JSON.stringify(legacy))
    check('A2 a legacy row reads back as botId:default', legacyRow?.botId === 'default', JSON.stringify(legacyRow?.botId))
    check('A3 a legacy row reads back as targetSession:main', legacyRow?.targetSession === 'main', JSON.stringify(legacyRow?.targetSession))
    check(
      'A4 loading a legacy store rewrites no row (zero loss)',
      rawRows().length === 1 && !('botId' in rawRows()[0]) && !('targetSession' in rawRows()[0]),
      JSON.stringify(rawRows()[0]),
    )
    hostCalls.length = 0
    await fireAgentJob('pj_legacy')
    const legacyEnsure = hostCalls.find((c) => c.name === 'ensureSessionDir')
    check('A5 legacy fire targets `main`', legacyEnsure?.args?.sessionId === 'main', JSON.stringify(legacyEnsure?.args))
    check('A6 legacy fire carries botId:default', legacyEnsure?.args?.botId === 'default', JSON.stringify(legacyEnsure?.args))

    // A traversal-shaped botId can only come from a hand-edited file; it must
    // never become the owner (the store is host-written, but the id is a path
    // segment in `main_<botId>`).
    writeRows([{ ...rawRows()[0], botId: '../../evil' }])
    const sanitised = await services.get('getPluginJob')({ id: 'pj_legacy' })
    check(
      'A7 a traversal-shaped botId never becomes the row owner',
      sanitised?.botId === 'default',
      JSON.stringify(sanitised?.botId),
    )
    writeRows([rawRows()[0]])
    check('A8 the sanitised row is still listed', (await services.get('listJobs')({})).length === 1)
  }

  // ── B. Bot A and Bot B rows are isolated by the list filter ───────────────
  const makeJob = async (botId, name, extra = {}) =>
    services.get('upsertJob')({
      kind: 'agent',
      goal: `${name} goal`,
      name,
      botId,
      schedule: { kind: 'interval', intervalMs: 600_000 },
      enabled: true,
      ...extra,
    })

  const jobA = await makeJob('botA', 'A daily', { targetSession: 'new' })
  const jobA2 = await makeJob('botA', 'A main')
  const jobB = await makeJob('botB', 'B daily')
  check('B1 creating under Bot A stamps botId:botA', jobA.botId === 'botA', JSON.stringify(jobA))
  check('B2 targetSession is persisted per job', jobA.targetSession === 'new' && jobA2.targetSession === 'main', `${jobA.targetSession}/${jobA2.targetSession}`)
  check('B3 creating under Bot B stamps botId:botB', jobB.botId === 'botB', JSON.stringify(jobB))

  const listA = await services.get('listJobs')({ botId: 'botA' })
  const listB = await services.get('listJobs')({ botId: 'botB' })
  const listAll = await services.get('listJobs')({})
  const listDefault = await services.get('listJobs')({ botId: 'default' })
  check('B4 Bot A sees exactly its own two jobs', listA.length === 2 && listA.every((j) => j.botId === 'botA'), JSON.stringify(listA.map((j) => [j.id, j.botId])))
  check('B5 Bot B sees exactly its own job', listB.length === 1 && listB[0].id === jobB.id, JSON.stringify(listB.map((j) => [j.id, j.botId])))
  check('B6 Bot B never sees a Bot A job', !listB.some((j) => j.id === jobA.id || j.id === jobA2.id))
  check('B7 the default bot still sees only the legacy row', listDefault.length === 1 && listDefault[0].id === 'pj_legacy', JSON.stringify(listDefault.map((j) => [j.id, j.botId])))
  check('B8 the unfiltered list still sees every bot (the tick must fire them all)', listAll.length === 4, JSON.stringify(listAll.map((j) => [j.id, j.botId])))
  check(
    'B9 the port service listPluginJobs honours the same filter',
    (await services.get('listPluginJobs')({ botId: 'botB' })).every((j) => j.botId === 'botB'),
  )
  // The UI/port may speak kebab-case like the agent tool's flat params.
  const kebab = await services.get('upsertJob')({
    kind: 'agent',
    goal: 'kebab goal',
    'bot-id': 'botB',
    'target-session': 'new',
    schedule: { kind: 'interval', intervalMs: 600_000 },
  })
  check('B10 kebab bot-id / target-session are accepted', kebab?.botId === 'botB' && kebab?.targetSession === 'new', JSON.stringify([kebab?.botId, kebab?.targetSession]))
  await services.get('removeJob')({ id: kebab.id })

  // ── C. a fire resolves the OWNING bot's session + model ───────────────────
  {
    hostCalls.length = 0
    await fireAgentJob(jobA2.id) // targetSession:'main'
    const ensureMain = hostCalls.find((c) => c.name === 'ensureSessionDir')
    const runMain = hostCalls.find((c) => c.name === 'agentRun')
    check('C1 targetSession:main targets the bot main chat `main_botA`', ensureMain?.args?.sessionId === 'main_botA', JSON.stringify(ensureMain?.args))
    check('C2 the fire passes botId:botA to ensureSessionDir', ensureMain?.args?.botId === 'botA', JSON.stringify(ensureMain?.args))
    check('C3 the agent run carries botId:botA', runMain?.args?.botId === 'botA', JSON.stringify(runMain?.args))
    check('C4 the run lands in the same bot main chat', runMain?.args?.sessionId === 'main_botA', JSON.stringify(runMain?.args))
    check(
      'C5 the run inherits the owning bot defaultModel',
      runMain?.args?.modelOverride?.providerId === 'provA' && runMain?.args?.modelOverride?.modelId === 'modelA',
      JSON.stringify(runMain?.args?.modelOverride),
    )
    check('C6 the fire keeps the #183 hidden trigger turn', runMain?.args?.hiddenUserTurn === true, JSON.stringify(runMain?.args))
    check(
      'C7 the recorded run row points at the bot main chat',
      (await services.get('getPluginJob')({ id: jobA2.id })).runs.at(-1)?.sessionId === 'main_botA',
      JSON.stringify((await services.get('getPluginJob')({ id: jobA2.id })).runs.at(-1)),
    )

    hostCalls.length = 0
    await fireAgentJob(jobA.id) // targetSession:'new'
    const ensureNew = hostCalls.find((c) => c.name === 'ensureSessionDir')
    const runNew = hostCalls.find((c) => c.name === 'agentRun')
    check(
      'C8 targetSession:new allocates a fresh bot-tagged session id',
      typeof ensureNew?.args?.sessionId === 'string' && /^auto_botA_[a-z0-9]+_[0-9a-f]{8}$/.test(ensureNew.args.sessionId),
      JSON.stringify(ensureNew?.args),
    )
    check('C9 the fresh session is not a main chat', !/^main/.test(String(ensureNew?.args?.sessionId)), ensureNew?.args?.sessionId)
    check('C10 the fresh session is created under botId:botA', ensureNew?.args?.botId === 'botA', JSON.stringify(ensureNew?.args))
    check('C11 the run in the new session still carries botId:botA', runNew?.args?.botId === 'botA', JSON.stringify(runNew?.args))
    check(
      'C12 the run lands in the freshly allocated session',
      runNew?.args?.sessionId === ensureNew?.args?.sessionId,
      `${runNew?.args?.sessionId} vs ${ensureNew?.args?.sessionId}`,
    )
    check(
      'C13 two `new` fires allocate two different session ids',
      await (async () => {
        const firstId = runNew?.args?.sessionId
        hostCalls.length = 0
        await fireAgentJob(jobA.id)
        const secondId = hostCalls.find((c) => c.name === 'agentRun')?.args?.sessionId
        return typeof firstId === 'string' && typeof secondId === 'string' && firstId !== secondId
      })(),
      JSON.stringify(hostCalls.map((c) => c.args?.sessionId)),
    )

    // An explicit job override always wins over the bot default.
    const overridden = await makeJob('botA', 'A pinned', {
      modelOverride: { providerId: 'pinP', modelId: 'pinM' },
    })
    hostCalls.length = 0
    await fireAgentJob(overridden.id)
    const runPinned = hostCalls.find((c) => c.name === 'agentRun')
    check(
      'C14 an explicit modelOverride beats the bot defaultModel',
      runPinned?.args?.modelOverride?.modelId === 'pinM',
      JSON.stringify(runPinned?.args?.modelOverride),
    )

    // A bot with no defaultModel ⇒ no modelOverride is invented.
    hostCalls.length = 0
    await fireAgentJob(jobB.id)
    const runB = hostCalls.find((c) => c.name === 'agentRun')
    check('C15 bot B never receives bot A\'s model', runB?.args?.modelOverride === undefined, JSON.stringify(runB?.args?.modelOverride))
    check('C16 bot B fires into its own main chat', runB?.args?.sessionId === 'main_botB', JSON.stringify(runB?.args))

    // A plugin job carries the bot too (its tool runs under the bot's chat).
    const pluginJob = await services.get('upsertJob')({
      kind: 'plugin',
      toolName: 'ping',
      botId: 'botA',
      schedule: { kind: 'interval', intervalMs: 600_000 },
      enabled: true,
    })
    hostCalls.length = 0
    await firePluginJob(pluginJob.id)
    const ensurePlugin = hostCalls.find((c) => c.name === 'ensureSessionDir')
    check('C17 a plugin job fires in its bot main chat', ensurePlugin?.args?.sessionId === 'main_botA', JSON.stringify(ensurePlugin?.args))
    check('C18 a plugin job passes botId:botA', ensurePlugin?.args?.botId === 'botA', JSON.stringify(ensurePlugin?.args))
    await services.get('removeJob')({ id: pluginJob.id })
    await services.get('removeJob')({ id: overridden.id })
  }

  // ── D. deleting a bot removes ONLY that bot's jobs ────────────────────────
  {
    const refused = await services.get('stopAndRemoveBotJobs')({ botId: 'default' })
    check('D1 default bot cleanup is refused without force', refused?.ok === false, JSON.stringify(refused))
    check('D2 the refusal carries the immutable-bot code', refused?.fatiaoCode === 'E_BOT_DEFAULT_IMMUTABLE', JSON.stringify(refused))
    check('D3 a refused cleanup removes nothing', rawRows().length === 4, rawRows().map((j) => j.id).join(','))

    const removed = await services.get('stopAndRemoveBotJobs')({ botId: 'botA' })
    check('D4 Bot A cleanup removes both of A\'s rows', removed?.ok === true && removed.removed === 2, JSON.stringify(removed))
    check('D5 the removed ids are exactly A\'s jobs', [...(removed?.ids ?? [])].sort().join(',') === [jobA.id, jobA2.id].sort().join(','), JSON.stringify(removed?.ids))
    const afterRows = rawRows()
    check('D6 Bot B\'s job survives the Bot A delete', afterRows.some((j) => j.id === jobB.id), afterRows.map((j) => j.id).join(','))
    check('D7 the default bot\'s legacy job survives it', afterRows.some((j) => j.id === 'pj_legacy'), afterRows.map((j) => j.id).join(','))
    check('D8 no Bot A row survives', !afterRows.some((j) => j.botId === 'botA'), JSON.stringify(afterRows.map((j) => [j.id, j.botId])))
    check('D9 the disk store is the authority (rows re-read from pluginJobs.json)', afterRows.length === 2, afterRows.length)

    // A deleted bot's row must not fire any more — the store no longer has it.
    hostCalls.length = 0
    await fireAgentJob(jobA2.id)
    check('D10 a removed job cannot fire any more', hostCalls.length === 0, JSON.stringify(hostCalls.map((c) => c.name)))

    // The alias action the docs/task name does the same thing.
    const forced = await services.get('deleteJobsForBot')({ botId: 'default', force: true })
    check('D11 force:true is the only way to clear the default bot', forced?.ok === true && forced.removed === 1, JSON.stringify(forced))
    check(
      'D12 clearing the default bot leaves Bot B\'s row untouched',
      rawRows().length === 1 && rawRows()[0].id === jobB.id,
      rawRows().map((j) => j.id).join(','),
    )

    // Same code path, called directly (the hook in bots/hooks.ts calls the service).
    const direct = removeBotJobs({ botId: 'botB' })
    check('D13 removeBotJobs is exported for the cascade hook', direct?.ok === true && direct.removed === 1, JSON.stringify(direct))
    check('D14 the store is empty for every bot afterwards', rawRows().length === 0 && (await services.get('listJobs')({})).length === 0, rawRows().length)
  }


  // ── F. host BotCronPort adapter + stopAndRemoveHostBotJobs ────────────────
  {
    const { createHostBotCronPort, stopAndRemoveHostBotJobs } = await import('./index.ts')
    const port = createHostBotCronPort()
    const created = await port.create({
      botId: 'botPort',
      goal: 'port goal',
      name: 'Port job',
      schedule: { kind: 'interval', intervalMs: 600_000 },
      enabled: true,
    })
    check('F1 createHostBotCronPort creates a bot-owned row', created.id.length > 0 && created.botId === 'botPort')
    const listed = await port.list('botPort')
    check('F2 port.list filters by botId', listed.length === 1 && listed[0].id === created.id)
    check('F3 port.get returns the row', (await port.get(created.id))?.id === created.id)
    const updated = await port.update(created.id, { name: 'Port job 2' })
    check('F4 port.update patches the row', updated?.name === 'Port job 2')
    const disabled = await port.setEnabled(created.id, false)
    check('F5 port.setEnabled toggles enabled', disabled?.enabled === false)
    check('F6 port.remove deletes the row', (await port.remove(created.id)) === true)
    check('F7 port.remove reports false for a missing row', (await port.remove(created.id)) === false)
    const direct = stopAndRemoveHostBotJobs('botPort')
    check('F8 stopAndRemoveHostBotJobs returns a structured result', direct.ok === true && direct.botId === 'botPort' && direct.removed === 0)
  }

  // ── E. the wiring itself, so a refactor cannot quietly drop it ────────────
  {
    const src = ['index.ts', 'store.ts', 'scheduler.ts', 'tools.ts']
      .map((f) => readFileSync(new URL('./' + f, import.meta.url), 'utf8'))
      .join('\n')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    check('E1 the fire path routes through jobSessionIdFor', /const sessionId = jobSessionIdFor\(job\)/.test(code))
    check('E2 the fire path resolves the row botId', /const botId = normalizeBotId\(job\.botId\)/.test(code))
    check('E3 both fire paths pass botId to agentRun/ensureSessionDir', (code.match(/botId/g) ?? []).length >= 6)
    check('E4 the delete filter is the row botId, not a guess', /j\.botId === botId|job\.botId === botId/.test(code))
    check('E5 the listing filter honours an optional botId', /function listPluginJobs\(botId\??:/.test(code))
  }
} finally {
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

if (failures > 0) {
  console.error(`\n${failures} FAILED (${passed} passed)`)
  process.exit(1)
}
console.log(`\nOK: ${passed} passed, 0 failed`)
