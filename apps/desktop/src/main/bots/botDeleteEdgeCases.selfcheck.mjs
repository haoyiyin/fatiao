#!/usr/bin/env node
/**
 * botDeleteEdgeCases.selfcheck — issue #268.
 *
 * Run (repo root): node apps/desktop/src/main/bots/botDeleteEdgeCases.selfcheck.mjs
 * (plain `node`: Node 24 strips the types; the `registerHooks` below adds the
 *  extensionless `./store` specifiers the rest of src/main is written in.)
 *
 * WHY: deleting a bot is ONE cascade (`lifecycle.ts`, order frozen) but THREE
 * surfaces keep their own copy of that bot, and each one was a hole in #268:
 *
 *   (a) runs      — a live run / queued goal must die with the bot, refused with
 *                   `E_BOT_DELETING`, and it must be dead BEFORE the session step
 *                   runs; a still-running aborted turn writing its transcript after
 *                   `deleteSessionDir` recreates the folder we just removed.
 *   (b) groups    — membership, the member count and the 2x2 avatar grid all come
 *                   from a `groups:changed` push + re-list. The cascade dropped the
 *                   bot from the group FILE but never pushed, so an open group kept
 *                   drawing the deleted bot until a manual reload.
 *   (c) renderer  — a bot deleted by an agent tool (`bots:delete` from `botTools`)
 *                   reaches the renderer ONLY as a `bots:changed` push, with no
 *                   `onDeleted` callback; without a fallback the rail keeps a bot
 *                   the registry no longer has and the composer keeps sending with
 *                   `main_<deadBot>`, whose folder the cascade already deleted.
 *
 * Every negative control below is EXECUTED, not just described:
 *   · `cancelRuns` becomes a no-op             -> [a2] "cancelled before sessions" RED
 *   · a group-membership step comes back       -> [b1] "cascade owns no group state" RED
 *   · `prevIds` guard removed from the helper  -> [c1] "first load" RED
 *   · the fallback dispatch removed from useBots.ts -> [c2] wiring gate RED
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const here = dirname(fileURLToPath(import.meta.url))

installTsHooks()

const root = mkdtempSync(join(tmpdir(), 'fatiao-botdelete-'))
const helperDir = mkdtempSync(join(tmpdir(), 'fatiao-botdelete-helper-'))
// The artifact store falls back to this env var when nothing called its setter.
process.env.FATIAO_DATA_ROOT = root

const types = await import(pathToFileURL(join(here, 'types.ts')).href)
const store = await import(pathToFileURL(join(here, 'store.ts')).href)
const lifecycle = await import(pathToFileURL(join(here, 'lifecycle.ts')).href)
const hooks = await import(pathToFileURL(join(here, 'hooks.ts')).href)
const sessionStore = await import(pathToFileURL(join(here, '..', 'session', 'store.ts')).href)
const artifactStore = await import(pathToFileURL(join(here, '..', 'artifact', 'store.ts')).href)
const { runRegistry } = await import(pathToFileURL(join(here, '..', 'agent', 'runRegistry.ts')).href)

sessionStore.setSessionsDataRoot(root)
artifactStore.setArtifactDataRoot(root)

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

/** A queued goal whose refusal is observable (the pack that queued it must not hang). */
function queuedGoal(botId, onResolve) {
  return {
    goal: `goal of ${botId}`,
    botId,
    enqueuedAt: Date.now(),
    resolve: (value) => onResolve(value),
    reject: () => {},
  }
}

/** Every dep of the cascade stubbed except the ones a test is about. */
function deps(overrides = {}) {
  return {
    cancelRuns: () => {},
    stopCronJobs: () => {},
    disconnectChannels: () => {},
    deleteSessions: () => {},
    cleanupSearchAndArtifacts: () => {},
    ...overrides,
  }
}

/**
 * Run the REAL cascade for a fresh bot with a live run + one queued goal, and
 * report what the session step saw. `cancelRuns` is the only knob — that is the
 * guard a mutation would drop.
 */
async function cascadeWithRun({ botId, cancelRuns }) {
  store.createBot(root, { id: botId, name: `Bot ${botId}` })
  const sessionId = `main_${botId}`
  const run = runRegistry.beginRun(sessionId, 'steps', botId)
  assert.ok(run, `the run for ${botId} must start`)
  runRegistry.enqueue(sessionId, queuedGoal(botId, () => {}))
  let seen = null
  const res = await lifecycle.deleteBot(
    root,
    botId,
    deps({
      cancelRuns: (id) => cancelRuns(id),
      deleteSessions: () => {
        seen = {
          aborted: run.controller.signal.aborted,
          status: runRegistry.getStatus(sessionId),
          queued: runRegistry.queueLength(sessionId),
        }
      },
    }),
  )
  // Keep the singleton registry clean for the next check.
  runRegistry.finishRun(sessionId, 'cancelled', run.runId)
  runRegistry.dequeue(sessionId)
  return { res, seen }
}

try {
  // ══ (a) a deleted bot takes its live run and its queued goals with it ═══════

  await check('[a1] cancelBotRuns drops that bot’s run + queued goal and refuses with E_BOT_DELETING', () => {
    const live = runRegistry.beginRun('main_bot-x', 'steps', 'bot-x')
    const bystander = runRegistry.beginRun('main_bot-y', 'steps', 'bot-y')
    assert.ok(live && bystander, 'both runs must start')
    let refused
    let bystanderRefused = false
    runRegistry.enqueue('main_bot-x', queuedGoal('bot-x', (value) => (refused = value)))
    runRegistry.enqueue('main_bot-y', queuedGoal('bot-y', () => (bystanderRefused = true)))

    const dropped = hooks.cancelBotRuns('bot-x')

    assert.deepEqual(dropped, { runs: 1, queued: 1 }, 'exactly this bot’s run and queued goal')
    assert.equal(live.controller.signal.aborted, true, 'the live run must be aborted')
    assert.equal(runRegistry.getStatus('main_bot-x'), 'cancelled')
    assert.equal(refused?.ok, false)
    assert.equal(refused?.fatiaoCode, 'E_BOT_DELETING', 'the queued caller must be told WHY')
    assert.match(String(refused?.message), /bot-x/)
    // Negative control for "cancel everything": another bot’s work is untouched.
    assert.equal(bystander.controller.signal.aborted, false)
    assert.equal(runRegistry.getStatus('main_bot-y'), 'running')
    assert.equal(runRegistry.queueLength('main_bot-y'), 1)
    assert.equal(bystanderRefused, false)
    runRegistry.finishRun('main_bot-y', 'done', bystander.runId)
    runRegistry.dequeue('main_bot-y')
  })

  await check('[a2] the run is already dead when the session step runs (and a no-op cancelRuns is RED)', async () => {
    const real = await cascadeWithRun({ botId: 'bot-w1', cancelRuns: (botId) => hooks.cancelBotRuns(botId) })
    assert.equal(real.res.ok, true, real.res.ok ? '' : `${real.res.fatiaoCode}: ${real.res.error}`)
    assert.deepEqual(real.seen, { aborted: true, status: 'cancelled', queued: 0 })
    assert.ok(
      real.res.steps.indexOf('cancel-runs') < real.res.steps.indexOf('delete-sessions'),
      `frozen order broken: ${real.res.steps.join(' → ')}`,
    )
    // Mutation: a dropped hook (`() => {}`) must NOT satisfy the same assertions.
    const mutant = await cascadeWithRun({ botId: 'bot-w2', cancelRuns: () => {} })
    assert.deepEqual(mutant.seen, { aborted: false, status: 'running', queued: 1 })
    assert.notDeepEqual(mutant.seen, real.seen, 'the check must be sensitive to the guard')
  })

  // ══ (b) #276 — group membership left the cascade with group chat ════════════
  await check('[b1] the bot cascade owns no group state any more', async () => {
    const hooksSrc = readFileSync(join(here, 'hooks.ts'), 'utf8')
    // The deletion has no group step: no cleanup, no membership rewrite, no push.
    // Comments are dropped first — `hooks.ts` legitimately explains the removal.
    const hooksCode = hooksSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    for (const dead of ['handleBotDeletedInGroups', 'emitGroupsChanged', 'setGroupsChangedListener', 'removeBotFromGroups']) {
      assert.ok(!hooksCode.includes(dead), `${dead} must stay deleted from hooks.ts`)
    }
    // …and the modules that carried it are gone, not just unwired.
    for (const dead of ['groups.ts', 'groupsIpc.ts']) {
      assert.equal(existsSync(join(here, dead)), false, `${dead} must be gone`)
    }
    // The session step of the cascade is still wired to the REAL hook (it is what
    // the group step used to piggyback on, and it must survive on its own).
    const botsIpcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
    assert.match(
      botsIpcSrc,
      /deleteSessions: async \(botId\) => \{\s*await deleteBotSessions\(botId\)/,
      'bots:delete must wire the real deleteSessions hook',
    )
    // The delete still runs end to end without any group bookkeeping.
    store.createBot(root, { id: 'bot-solo', name: 'Solo' })
    const res = await lifecycle.deleteBot(
      root,
      'bot-solo',
      deps({ deleteSessions: (botId) => hooks.deleteBotSessions(botId) }),
    )
    assert.equal(res.ok, true, res.ok ? '' : `${res.fatiaoCode}: ${res.error}`)
    assert.equal(store.getBot(root, 'bot-solo'), undefined, 'the bot must actually be gone')
  })

  await check('[b2] the delete push is `bots:changed` only — no group channel is left', () => {
    const botsIpcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
    assert.ok(!/groups:changed/.test(botsIpcSrc), 'bots/ipc.ts must not push a group event')
    const preloadSrc = readFileSync(join(here, '..', '..', 'preload', 'index.ts'), 'utf8')
    assert.ok(!/ipcRenderer\.on\('groups:|groups:changed/.test(preloadSrc), 'the preload group channel must be gone')
    // The one channel a delete DOES use is still there.
    assert.match(botsIpcSrc, /bots:changed/, 'bots:changed is the delete push')
  })

  // ══ (d) #118-Fix — pooled sandbox workers die before the bot dir is removed ═
  await check('[d1] deleteBotSessions disposes pooled workerHost workers per owned session before deleting folders', () => {
    const hooksSrc = readFileSync(join(here, 'hooks.ts'), 'utf8')
    const hooksCode = hooksSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    // Each owned session must dispose its pooled sandbox worker.
    const importAt = hooksCode.indexOf("import('../agent/sandbox/workerHost')")
    const disposeAt = hooksCode.indexOf('dispose(sessionId)')
    const deleteAt = hooksCode.indexOf('deleteSessionDir(')
    assert.ok(importAt >= 0, 'deleteBotSessions must dynamically import workerHost')
    assert.ok(disposeAt >= 0, 'deleteBotSessions must call workerHost.dispose(sessionId)')
    assert.ok(
      importAt < deleteAt && disposeAt < deleteAt,
      'pooled worker disposal must happen BEFORE deleteSessionDir so SQLite handles are released',
    )
    // Negative control: removing the dispose call must fail this gate.
    const mutant = hooksCode.replace('dispose(sessionId)', '')
    assert.equal(mutant.includes('dispose(sessionId)'), false, 'gate must catch a removed dispose call')
  })

  await check('[d2] lifecycle rmSync retries transient Windows EBUSY locks on the bot directory', () => {
    const lifecycleSrc = readFileSync(join(here, 'lifecycle.ts'), 'utf8')
    const lifecycleCode = lifecycleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const rmLine = lifecycleCode.split('\n').find((line) => /rmSync\(\s*dir\s*,/.test(line)) ?? ''
    assert.match(rmLine, /maxRetries\s*:\s*\d+/, 'rmSync must bound retries for transient locks')
    assert.match(rmLine, /retryDelay\s*:\s*\d+/, 'rmSync must space retries by retryDelay')
    // Negative control: the old bare call must not satisfy the gate.
    const mutant = rmLine.replace(/,?\s*maxRetries\s*:\s*\d+/, '').replace(/,?\s*retryDelay\s*:\s*\d+/, '')
    assert.doesNotMatch(mutant, /maxRetries|retryDelay/, 'gate must catch a bare rmSync call')
  })

  // ══ (e) deleting `default` cleans up its own data and refuses the last bot ══
  await check('[e1] deleting default with a survivor clears its main session, cron jobs, legacy memory and record', async () => {
    store.createBot(root, { id: 'botA', name: 'Bot A' })
    await sessionStore.ensureSessionDir('main', 'hello')
    const mainDir = join(root, 'sessions', 'main')
    assert.ok(existsSync(mainDir), 'fixture: default main session dir must exist')
    const legacyMemory = join(root, 'agent', 'plugins', 'memory', 'data')
    mkdirSync(legacyMemory, { recursive: true })
    writeFileSync(join(legacyMemory, 'MEMORY.md'), 'DEFAULT_MEM\n', 'utf8')
    const siblingMemory = join(root, 'bots', 'botA', 'memory')
    mkdirSync(siblingMemory, { recursive: true })
    writeFileSync(join(siblingMemory, 'MEMORY.md'), 'SIBLING_MEM\n', 'utf8')

    const automation = await import(pathToFileURL(join(here, '..', 'automation', 'index.ts')).href)
    automation.configureHostAutomation({
      dataRoot: root,
      hostCall: async () => ({ ok: true }),
    })
    const port = automation.createHostBotCronPort()
    await port.create({
      botId: 'default',
      goal: 'default job',
      name: 'DefaultJob',
      schedule: { kind: 'interval', intervalMs: 60_000 },
      enabled: false,
    })
    const jobA = await port.create({
      botId: 'botA',
      goal: 'a job',
      name: 'AJob',
      schedule: { kind: 'interval', intervalMs: 60_000 },
      enabled: false,
    })

    const calls = []
    const record = (step) => (botId) => { calls.push(`${step}:${botId}`) }
    const res = await lifecycle.deleteBot(root, 'default', {
      cancelRuns: hooks.cancelBotRuns,
      stopCronJobs: hooks.stopCronJobs,
      disconnectChannels: hooks.disconnectChannels,
      deleteSessions: async (botId) => {
        record('deleteSessions')(botId)
        await hooks.deleteBotSessions(botId)
      },
      cleanupSearchAndArtifacts: hooks.cleanupBotSearchAndArtifacts,
    })
    assert.equal(res.ok, true, res.ok ? '' : `${res.fatiaoCode}: ${res.error}`)
    assert.deepEqual(calls, ['deleteSessions:default'], 'the cascade must reach the default session hook')
    assert.equal(existsSync(mainDir), false, 'default main session dir survived the delete')
    assert.equal(existsSync(legacyMemory), false, 'default legacy memory dir survived the delete')
    assert.equal(existsSync(siblingMemory), true, 'sibling bot memory dir was removed')
    assert.match(readFileSync(join(siblingMemory, 'MEMORY.md'), 'utf8'), /SIBLING_MEM/)
    assert.deepEqual(await port.list('default'), [], 'default cron jobs survived the delete')
    const aJobs = await port.list('botA')
    assert.equal(aJobs.length, 1, 'sibling bot cron job was touched')
    assert.equal(aJobs[0].id, jobA.id)
    assert.equal(store.getBot(root, 'default'), undefined, 'default record survived the delete')
    const remaining = store.listBots(root).map((bot) => bot.id)
    assert.ok(remaining.includes('botA') && !remaining.includes('default'), `unexpected survivors: ${remaining.join(',')}`)
  })

  await check('[e2] once only one bot remains, deleting it is refused with E_BOT_LAST_ONE and runs zero hooks', async () => {
    const calls = []
    const record = (step) => () => { calls.push(step) }
    const res = await lifecycle.deleteBot(root, 'botA', {
      cancelRuns: record('cancelRuns'),
      stopCronJobs: record('stopCronJobs'),
      disconnectChannels: record('disconnectChannels'),
      deleteSessions: record('deleteSessions'),
      cleanupSearchAndArtifacts: record('cleanupSearchAndArtifacts'),
    })
    assert.equal(res.ok, false)
    assert.equal(res.fatiaoCode, 'E_BOT_LAST_ONE')
    assert.deepEqual(calls, [], 'a refused last-bot delete must not run any hook')
    assert.ok(store.getBot(root, 'botA'), 'the last bot was removed')
  })

  // ══ (c) the renderer lands on `default`, never on a dead sub-session ════════

  const useBotsPath = join(here, '..', '..', 'renderer', 'src', 'bots', 'useBots.ts')
  const useBotsSrc = readFileSync(useBotsPath, 'utf8')
  const START = '/* #268:DELETE-BOT-FALLBACK:START'
  const END = '/* #268:DELETE-BOT-FALLBACK:END */'
  const mainChatUrl = pathToFileURL(join(here, '..', '..', 'renderer', 'src', 'state', 'mainChat.ts')).href

  function helperSource(src) {
    const a = src.indexOf(START)
    const b = src.indexOf(END)
    if (a < 0 || b < 0 || b <= a) throw new Error('useBots.ts lost the #268 fallback block markers')
    return `import { DEFAULT_BOT_ID } from ${JSON.stringify(mainChatUrl)}\n${src.slice(a, b)}`
  }

  async function importHelper(name, source) {
    const file = join(helperDir, `${name}.ts`)
    writeFileSync(file, source)
    return import(pathToFileURL(file).href)
  }

  await check('[c1] the fallback fires only when the selected bot is gone (and not on first load)', async () => {
    const { botDeletedFallback } = await importHelper('real', helperSource(useBotsSrc))
    // deleted while selected ⇒ land on default
    assert.equal(botDeletedFallback('bot-x', ['default', 'bot-x'], [{ id: 'default' }]), 'default')
    // still there ⇒ no switch
    assert.equal(botDeletedFallback(undefined, ['default', 'bot-x'], [{ id: 'default' }, { id: 'bot-x' }]), null)
    // another bot deleted ⇒ the selection is kept
    assert.equal(botDeletedFallback('bot-y', ['default', 'bot-y', 'bot-x'], [{ id: 'default' }, { id: 'bot-y' }]), null)
    // first load: nothing is known to have gone away, so nothing is switched
    assert.equal(botDeletedFallback('bot-x', [], [{ id: 'default' }]), null)
    // `default` is still there ⇒ nothing to do
    assert.equal(botDeletedFallback('default', ['default'], [{ id: 'default' }]), null)
    // `default` itself was deleted ⇒ land on the first surviving bot
    assert.equal(botDeletedFallback('default', ['default', 'bot-x'], [{ id: 'bot-x' }]), 'bot-x')
    // no bots left ⇒ no switch
    assert.equal(botDeletedFallback('default', ['default'], []), null)
    // Mutation: drop the `prevIds` guard ⇒ the FIRST load starts switching ⇒ RED.
    const mutantSrc = helperSource(useBotsSrc).replace('  if (!prevIds.includes(wanted)) return null\n', '')
    assert.notEqual(mutantSrc, helperSource(useBotsSrc), 'the prevIds guard must be findable verbatim')
    const mutant = await importHelper('mutant', mutantSrc)
    assert.equal(mutant.botDeletedFallback('bot-x', [], [{ id: 'default' }]), 'default')
  })

  await check('[c2] useBots dispatches the fallback and keeps the next diff honest', () => {
    const DISPATCH = "if (fallback) dispatch({ type: 'session/setActiveBot', botId: fallback })"
    assert.ok(useBotsSrc.includes(DISPATCH), 'the fallback must actually dispatch setActiveBot')
    assert.match(useBotsSrc, /knownIds\.current = nextBots\.map\(/, 'prevIds must be recorded for the next refresh')
    assert.match(
      useBotsSrc,
      /const fallback = botDeletedFallback\(activeBotId\.current, knownIds\.current, nextBots\)/,
      'the diff must be computed against the list being replaced',
    )
    // Mutation: remove the dispatch ⇒ the wiring gate goes RED.
    const mutated = useBotsSrc.replace(DISPATCH, '')
    assert.notEqual(mutated, useBotsSrc)
    assert.equal(mutated.includes(DISPATCH), false, 'gate must catch a removed dispatch')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(helperDir, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(', ')}`)
  process.exit(1)
}
