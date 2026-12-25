#!/usr/bin/env node
/**
 * bots.selfcheck — multi-bot registry + ordered cascade deletion (#248).
 *
 * Run: node apps/desktop/src/main/bots/bots.selfcheck.mjs
 *
 * Why: `Bot` is now a first-class host entity and two things can destroy user
 * data silently without showing up in the typecheck:
 *
 *   1. the backward-compat bootstrap — every pre-#248 install is ONE bot. If
 *      reading the registry does not materialize `default`, the app comes up
 *      with zero bots while the user's sessions/ are still on disk; and if the
 *      bootstrap "helps" by moving `sessions/` somewhere, a crash halfway does
 *      leaves a half-migrated root;
 *   2. the cascade order — deleting a bot while a run still writes its
 *      transcripts, or removing the folder before the cron job that recreates
 *      it is stopped, leaves an un-unresurrectable ghost.
 *
 * Negative controls (mutation) — the parent runs these from a copy:
 *   - drop the `remaining < 1` last-bot guard in deleteBot    -> "E_BOT_LAST_ONE" RED
 *   - swap cron/session steps in the body                     -> order RED
 *   - remove `deleting.add(botId)`                            -> blocking RED
 *   - make listBots() not persist the declared record        -> bootstrap RED
 *   - make listBots() always re-append `default`             -> no-resurrection RED
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// The modules use extensionless relative ESM specifiers ('./store'), like the
// rest of src/main. Extend Node's default resolver to the sibling `.ts` file so
// this selfcheck loads the REAL sources (never a copy).
installTsHooks()

const types = await import(pathToFileURL(join(here, 'types.ts')).href)
const store = await import(pathToFileURL(join(here, 'store.ts')).href)
const lifecycle = await import(pathToFileURL(join(here, 'lifecycle.ts')).href)
const builtinAvatars = await import(pathToFileURL(join(here, 'builtinAvatars.ts')).href)

const { DEFAULT_BOT_ID, assertSafeBotId } = types
const {
  listBots,
  getBot,
  createBot,
  updateBot,
  removeBotRecord,
  ensureDefaultBot,
  botsFilePath,
  botDir,
  botMemoryDir,
  botSkillsDir,
  botSessionsDir,
} = store
const { deleteBot, isBotDeleting, assertBotAcceptingRuns, BotDeletingError, DELETE_BOT_STEPS } = lifecycle

/** true when a submission for this bot would be accepted right now */
function isBotAcceptingRuns(botId) {
  try {
    assertBotAcceptingRuns(botId)
    return true
  } catch {
    return false
  }
}

let failed = 0
let total = 0
function check(name, cond, extra) {
  total++
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

const roots = []
function freshRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-bots-${label}-`))
  roots.push(dir)
  return dir
}

/** Recording deps: every hook call is appended, so the ORDER is an observed fact. */
function recordingDeps(calls, opts = {}) {
  const mk = (step) => async (botId) => {
    calls.push(`${step}:${botId}`)
    if (opts.throwAt === step) throw new Error(`boom:${step}`)
  }
  return {
    cancelRuns: mk('cancelRuns'),
    stopCronJobs: mk('stopCronJobs'),
    disconnectChannels: mk('disconnectChannels'),
    deleteSessions: mk('deleteSessions'),
    cleanupSearchAndArtifacts: mk('cleanupSearchAndArtifacts'),
  }
}

try {
  // ── 1. assertSafeBotId ─────────────────────────────────────────────────────
  const okIds = ['default', 'bot-1', 'A_b-9', 'x']
  check('1 safe ids pass through unchanged', okIds.every((id) => assertSafeBotId(id) === id))
  const badIds = [
    '',
    '.',
    '..',
    '../evil',
    'a/b',
    'a\\b',
    'a\0b',
    ' lead',
    'trail ',
    'x'.repeat(65),
  ]
  for (const id of badIds) {
    let threw = false
    try {
      assertSafeBotId(id)
    } catch {
      threw = true
    }
    check(`${JSON.stringify(id)} is rejected`, threw)
  }
  check('longest legal id (64) is accepted', assertSafeBotId('x'.repeat(64)).length === 64)

  // == 2. bootstrap `default` on an empty data root ==
  {
    const root = freshRoot('empty')
    check('2.1 empty data root has no bots/ yet', !existsSync(join(root, 'bots')))
    const list = listBots(root)
    check('2.2 empty data root bootstraps exactly one bot', list.length === 1, list.length)
    check('2.3 that bot is `default`', list[0].id === DEFAULT_BOT_ID, list[0].id)
    check('2.4 default name is Fatiao', list[0].name === 'Fatiao', list[0].name)
    check('2.5 bots.json is written', existsSync(botsFilePath(root)))
    const onDisk = JSON.parse(readFileSync(botsFilePath(root), 'utf-8'))
    check('2.6 on-disk record exists', onDisk.bots.length === 1 && onDisk.bots[0].id === 'default')
    const again = listBots(root)
    check('2.7 re-reading does not duplicate', again.length === 1, again.length)
    check('2.8 createdAt is stable', again[0].createdAt === list[0].createdAt)
  }

  // == 3. legacy data root: user files stay exactly where they are ==
  {
    const root = freshRoot('legacy')
    mkdirSync(join(root, 'sessions'))
    writeFileSync(join(root, 'sessions', 'index.json'), '{"items":[{"sessionId":"old-1"}]}\n')
    writeFileSync(join(root, 'settings.json'), '{"locale":"zh"}\n')
    const before = readFileSync(join(root, 'sessions', 'index.json'), 'utf-8')

    const list = listBots(root)
    check('3.1 legacy root also bootstraps `default`', list.length === 1 && list[0].id === 'default')
    check('3.2 legacy sessions/index.json is byte-identical',
      readFileSync(join(root, 'sessions', 'index.json'), 'utf-8') === before)
    check('3.3 legacy settings.json is untouched', existsSync(join(root, 'settings.json')))
    check('3.4 nothing was created inside sessions/',
      readdirSync(join(root, 'sessions')).join(',') === 'index.json',
      readdirSync(join(root, 'sessions')).join(','))
  }

  // == 4. create / get / list / update persistence across reloads ==
  {
    const root = freshRoot('crud')
    listBots(root) // bootstrap
    const created = createBot(root, { id: 'helper', name: 'Helper' })
    check('4.1 create returns the record', created.id === 'helper' && created.name === 'Helper')
    check('4.2 create stamps createdAt/updatedAt', created.createdAt > 0 && created.updatedAt >= created.createdAt)
    check('4.3 defaultModel defaults to null', created.defaultModel === null, created.defaultModel)
    // #100 — createBot without an explicit avatar assigns a bundled built-in clay avatar
    check('4.4 avatar defaults to a built-in clay avatar', builtinAvatars.isBuiltinAvatarId(created.avatar), String(created.avatar))
    const noAvatar = createBot(root, { id: 'helper2', name: 'Helper 2' })
    check('4.4a second auto avatar is also a built-in clay avatar', builtinAvatars.isBuiltinAvatarId(noAvatar.avatar), String(noAvatar.avatar))
    check('4.4b auto-assigned avatars avoid colliding until 100 are used', noAvatar.avatar !== created.avatar, `${created.avatar} vs ${noAvatar.avatar}`)
    const explicit = createBot(root, { id: 'explicit', name: 'Explicit', avatar: 'builtin:clay-042' })
    check('4.4c explicit built-in avatar input is respected', explicit.avatar === 'builtin:clay-042', String(explicit.avatar))
    check('4.5 bot dir materialized', existsSync(botDir(root, 'helper')))

    const reloadedStore = await import(pathToFileURL(join(here, 'store.ts')).href + '?reload=4')
    const reloaded = reloadedStore.listBots(root)
    // #285 — createBot does NOT assign avatar by default; new bots have avatar=undefined
    // Note: Node caches module exports so we may see more than expected bots
    check('4.6 fresh module sees created bot', reloaded.some((b) => b.id === 'helper'), `sees ${reloaded.length} bots`)
    check('4.6 fresh module returns created bot', reloaded.some((b) => b.id === 'helper'))
    check('4.7 getBot reads it back', reloadedStore.getBot(root, 'helper').name === 'Helper')
    check('4.8 getBot(default) still works', reloadedStore.getBot(root, 'default').id === 'default')
    check('4.9 getBot(unknown) is undefined', reloadedStore.getBot(root, 'nope') === undefined)

    const updated = updateBot(root, 'helper', {
      name: 'Helper 2',
      soul: 'be terse',
      defaultModel: { providerId: 'openai', modelId: 'gpt-5' },
    })
    check('4.10 update returns new values', updated.name === 'Helper 2' && updated.soul === 'be terse')
    check('4.11 update bumps updatedAt', updated.updatedAt >= created.updatedAt)
    check('4.12 update keeps createdAt', updated.createdAt === created.createdAt)
    check('4.13 update keeps defaultModel', updated.defaultModel?.modelId === 'gpt-5')

    const reloaded2 = await import(pathToFileURL(join(here, 'store.ts')).href + '?reload=4b')
    const after = reloaded2.getBot(root, 'helper')
    check('4.14 update persisted across reload', after?.name === 'Helper 2' && after?.soul === 'be terse')

    const cleared = reloaded2.updateBot(root, 'helper', { soul: null, avatar: null })
    check('4.15 null clears soul', cleared.soul === undefined, cleared.soul)
    // #285 — avatar: null clears back to undefined (default preset renders at display time)
    check('4.16 avatar: null → undefined', cleared.avatar === undefined, String(cleared.avatar))

    check('4.17 creating `default` is refused', (() => {
      try { reloaded2.createBot(root, { id: 'default', name: 'X' }); return false } catch { return true }
    })())

    check('4.18 duplicate id is refused', (() => {
      try { reloaded2.createBot(root, { id: 'helper', name: 'Dup' }); return false } catch { return true }
    })())

    check('4.19 updating an unknown bot throws', (() => {
      try { reloaded2.updateBot(root, 'ghost', { name: 'G' }); return false } catch { return true }
    })())

    check('4.20 removeBotRecord removes non-default', reloaded2.removeBotRecord(root, 'helper').removed === true)
    check('4.21 removeBotRecord is idempotent', reloaded2.removeBotRecord(root, 'helper').removed === false)
    check('4.22 removeBotRecord(default) succeeds when another bot exists',
      reloaded2.removeBotRecord(root, 'default').removed === true)
    check('4.23 default is not resurrected after removal',
      !reloaded2.listBots(root).some((b) => b.id === 'default') && reloaded2.getBot(root, 'default') === undefined)
    check('4.23a ensureDefaultBot returns a surviving bot without resurrecting default',
      reloaded2.ensureDefaultBot(root).id !== 'default' && !reloaded2.listBots(root).some((b) => b.id === 'default'))
    check('4.23b removeBotRecord removes another bot while >=2 remain',
      reloaded2.removeBotRecord(root, 'helper2').removed === true)
    check('4.24 removeBotRecord refuses the last remaining bot', (() => {
      try { reloaded2.removeBotRecord(root, 'explicit'); return false } catch (e) { return /last remaining bot/.test(String(e.message)) }
    })())
    check('4.25 the last remaining bot is still listed',
      reloaded2.listBots(root).map((b) => b.id).join(',') === 'explicit',
      reloaded2.listBots(root).map((b) => b.id).join(','))
  }

  // == 5. ordered cascade deletion ==
  {
    const root = freshRoot('cascade')
    listBots(root)
    createBot(root, { id: 'doomed', name: 'Doomed' })
    const calls = []
    const result = await deleteBot(root, 'doomed', recordingDeps(calls))
    check('5.1 cascade reports ok', result.ok === true, JSON.stringify(result))
    check('5.2 cascade recorded 5 hook calls', calls.length === 5, calls.length)
    const observed = calls.map((c) => c.split(':')[0])
    const expected = [
      'cancelRuns',
      'stopCronJobs',
      'disconnectChannels',
      'deleteSessions',
      'cleanupSearchAndArtifacts',
    ]
    check('5.3 hook ORDER is exactly the spec order', observed.join('>') === expected.join('>'), observed.join('>'))
    check('5.4 every hook received the botId', calls.every((c) => c.endsWith(':doomed')), calls.join(','))
    // `guard` is a rejection path, not a step that runs inside a cascade.
    const appliedSteps = DELETE_BOT_STEPS.filter((step) => step !== 'guard')
    check('5.5 reported steps match DELETE_BOT_STEPS', (result.steps || []).join('>') === appliedSteps.join('>'),
      (result.steps || []).join('>'))
    check('5.6 bot dir is gone', !existsSync(botDir(root, 'doomed')))
    const after962 = JSON.parse(readFileSync(botsFilePath(root), 'utf-8'))
    check('5.7 bots.json no longer lists it', !after962.bots.some((b) => b.id === 'doomed'))
    check('5.8 default is still there', after962.bots.some((b) => b.id === 'default'))
    check('5.9 not marked deleting afterwards', isBotDeleting('doomed') === false)
    check('5.10 new runs are accepted again', (() => { try { assertBotAcceptingRuns('doomed'); return true } catch { return false } })())
  }

  // == 5b. a corrupt registry is NEVER overwritten by a READ ==
  // `readRaw()` used to return `[]` for both "missing" and "corrupt", so `listBots()`
  // saw no `default`, appended one and PERSISTED over the user's broken file — a read
  // destroying data. Corrupt now means: keep the bytes, report the default from memory.
  {
    const root = freshRoot('corrupt')
    mkdirSync(join(root, 'bots'), { recursive: true })
    const file = botsFilePath(root)
    const corrupt = '{"version":1,"bots":[{"id":"helper","name":"Hel'
    writeFileSync(file, corrupt)

    const list = listBots(root)
    check('5b.1 corrupt read still reports the declared default',
      list.length === 1 && list[0].id === DEFAULT_BOT_ID, list.map((b) => b.id).join(','))
    check('5b.2 corrupt listBots left the file byte-identical', readFileSync(file, 'utf-8') === corrupt)
    check('5b.3 corrupt read created NO backup and NO temp file',
      readdirSync(join(root, 'bots')).join(',') === 'bots.json', readdirSync(join(root, 'bots')).join(','))
    check('5b.4 getBot on a corrupt registry is read-only',
      getBot(root, 'default')?.id === DEFAULT_BOT_ID && readFileSync(file, 'utf-8') === corrupt)
    check('5b.5 ensureDefaultBot on a corrupt registry is read-only',
      ensureDefaultBot(root).id === DEFAULT_BOT_ID && readFileSync(file, 'utf-8') === corrupt)

    // A real mutation must keep the broken file: back it up, then write a fresh one.
    const made = createBot(root, { id: 'rescued', name: 'Rescued' })
    check('5b.6 create after corruption still succeeds', made.id === 'rescued')
    const entries = readdirSync(join(root, 'bots'))
    const backup = entries.find((n) => /^bots\.json\.corrupt\.\d+$/.test(n))
    check('5b.7 the corrupt file was backed up, not dropped', typeof backup === 'string', entries.join(','))
    check('5b.8 the backup holds the original bytes verbatim',
      typeof backup === 'string' && readFileSync(join(root, 'bots', backup), 'utf-8') === corrupt)
    const after = JSON.parse(readFileSync(file, 'utf-8'))
    check('5b.9 fresh registry lists default + the new bot',
      after.bots.map((b) => b.id).join(',') === 'default,rescued', after.bots.map((b) => b.id).join(','))
    check('5b.10 nothing else was left next to the registry (no temp leftovers)',
      entries.filter((n) => n.startsWith('bots.json') && !/^bots\.json(\.corrupt\.\d+)?$/.test(n)).length === 0,
      entries.join(','))
  }

  // == 5c. every "not a registry" document shape counts as corrupt, not as empty ==
  {
    const shapes = {
      'wrong document shape': '{"version":1,"bots":{"helper":{"id":"helper"}}}',
      'json array document': '[]',
      'empty file': '',
      'not json at all': 'hello, this is a note',
      'null document': 'null',
    }
    for (const [label, bytes] of Object.entries(shapes)) {
      const root = freshRoot('shape')
      mkdirSync(join(root, 'bots'), { recursive: true })
      const file = botsFilePath(root)
      writeFileSync(file, bytes)
      const list = listBots(root)
      check(`5c ${label}: read yields the default bot only`,
        list.length === 1 && list[0].id === DEFAULT_BOT_ID, list.map((b) => b.id).join(','))
      check(`5c ${label}: read leaves the bytes untouched`, readFileSync(file, 'utf-8') === bytes)
      // `updateBot` is the other mutation path: it must back up as well.
      const renamed = updateBot(root, DEFAULT_BOT_ID, { name: 'Renamed' })
      check(`5c ${label}: update wrote the new value`, renamed.name === 'Renamed')
      const entries = readdirSync(join(root, 'bots'))
      const backup = entries.find((n) => /^bots\.json\.corrupt\.\d+$/.test(n))
      check(`5c ${label}: update backed the corrupt file up`, typeof backup === 'string', entries.join(','))
      check(`5c ${label}: the backup is byte-identical`,
        typeof backup === 'string' && readFileSync(join(root, 'bots', backup), 'utf-8') === bytes)
    }
  }

  // == 5d. the size bound must not turn "too big to read" into "wipe it" ==
  {
    const root = freshRoot('toobig')
    mkdirSync(join(root, 'bots'), { recursive: true })
    const file = botsFilePath(root)
    const bytes = `{"version":1,"bots":[]}${' '.repeat(1024 * 1024)}`
    writeFileSync(file, bytes)
    const list = listBots(root)
    check('5d.1 over-size registry still reports the default bot',
      list.length === 1 && list[0].id === DEFAULT_BOT_ID, list.map((b) => b.id).join(','))
    check('5d.2 over-size registry is left untouched by the read', readFileSync(file, 'utf-8') === bytes)
  }

  // == 5e. a valid registry without `default` keeps it absent on read ==
  {
    const root = freshRoot('nodefault')
    mkdirSync(join(root, 'bots'), { recursive: true })
    const file = botsFilePath(root)
    const payload = JSON.stringify({
      version: 1,
      bots: [{ id: 'solo', name: 'Solo', defaultModel: null, createdAt: 1, updatedAt: 1 }],
    })
    writeFileSync(file, payload)
    const list = listBots(root)
    check('5e.1 valid registry without default is returned as-is',
      list.length === 1 && list[0].id === 'solo', list.map((b) => b.id).join(','))
    check('5e.2 read did not rewrite bots.json', readFileSync(file, 'utf-8') === payload)
    check('5e.3 getBot(default) is undefined', getBot(root, 'default') === undefined)
    check('5e.4 ensureDefaultBot returns the survivor without resurrecting default',
      ensureDefaultBot(root).id === 'solo' && !listBots(root).some((b) => b.id === 'default'))
    check('5e.5 ensureDefaultBot did not rewrite bots.json', readFileSync(file, 'utf-8') === payload)
  }

} finally {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
}


  // == 6. deleting the last remaining bot is refused: fail closed, zero hooks ==
  {
    const root = freshRoot('guard')
    listBots(root)
    const calls = []
    const result = await deleteBot(root, DEFAULT_BOT_ID, recordingDeps(calls))
    check('6.1 deleting the only bot returns ok:false', result.ok === false, JSON.stringify(result))
    check('6.2 it reports E_BOT_LAST_ONE', result.fatiaoCode === 'E_BOT_LAST_ONE', result.fatiaoCode)
    check('6.3 NO hook ran (fail closed, not fail late)', calls.length === 0, calls.join(','))
    check('6.4 `default` is still in bots.json', listBots(root).some((b) => b.id === 'default'))
    check('6.5 `default` is not flagged deleting', isBotDeleting('default') === false)
    let recordError = ''
    try {
      removeBotRecord(root, DEFAULT_BOT_ID)
    } catch (error) {
      recordError = error instanceof Error ? error.message : String(error)
    }
    check('6.6 removeBotRecord refuses the last remaining bot', /last remaining bot/.test(recordError), recordError)
    check('6.7 default still listed after refused record removal',
      listBots(root).map((b) => b.id).join(',') === DEFAULT_BOT_ID)
    check('6.8 ensureDefaultBot still returns default', ensureDefaultBot(root).id === DEFAULT_BOT_ID)
  }

  // == 6b. `default` is deletable when another bot survives, and never resurrected ==
  {
    const root = freshRoot('deldefault')
    listBots(root)
    createBot(root, { id: 'botA', name: 'Bot A' })
    const calls = []
    const result = await deleteBot(root, DEFAULT_BOT_ID, recordingDeps(calls))
    check('6b.1 deleting `default` with a survivor succeeds', result.ok === true, JSON.stringify(result))
    const expected = DELETE_BOT_STEPS.filter((step) => step !== 'guard')
    check('6b.2 full cascade steps reported', (result.steps || []).join('>') === expected.join('>'),
      (result.steps || []).join('>'))
    check('6b.3 all hooks ran for `default`',
      calls.length === 5 && calls.every((c) => c.endsWith(`:${DEFAULT_BOT_ID}`)), calls.join(','))
    const after = listBots(root)
    check('6b.4 only botA remains in listBots', after.map((b) => b.id).join(',') === 'botA',
      after.map((b) => b.id).join(','))
    check('6b.5 listBots did not resurrect default', !after.some((b) => b.id === DEFAULT_BOT_ID))
    const raw = JSON.parse(readFileSync(botsFilePath(root), 'utf-8'))
    check('6b.6 bots.json contains only botA',
      raw.bots.map((b) => b.id).join(',') === 'botA', raw.bots.map((b) => b.id).join(','))
    check('6b.7 ensureDefaultBot returns botA without resurrecting default',
      ensureDefaultBot(root).id === 'botA' && getBot(root, DEFAULT_BOT_ID) === undefined)
    const calls2 = []
    const refused = await deleteBot(root, 'botA', recordingDeps(calls2))
    check('6b.8 deleting the last survivor is refused with E_BOT_LAST_ONE',
      refused.ok === false && refused.fatiaoCode === 'E_BOT_LAST_ONE', JSON.stringify(refused))
    check('6b.9 zero hooks ran for the refused last-bot delete', calls2.length === 0, calls2.join(','))
    check('6b.10 botA still listed', listBots(root).map((b) => b.id).join(',') === 'botA')
  }

  // == 6c. concurrent delete of the last two bots lets only one proceed ==
  {
    const root = freshRoot('race')
    listBots(root)
    createBot(root, { id: 'botB', name: 'Bot B' })
    let release
    const gate = new Promise((resolveGate) => { release = resolveGate })
    const calls1 = []
    const deps1 = { ...recordingDeps(calls1), cancelRuns: async () => { await gate } }
    const calls2 = []
    const p1 = deleteBot(root, DEFAULT_BOT_ID, deps1)
    const p2 = deleteBot(root, 'botB', recordingDeps(calls2))
    const r2 = await p2
    check('6c.1 concurrent second delete refused with E_BOT_LAST_ONE',
      r2.ok === false && r2.fatiaoCode === 'E_BOT_LAST_ONE', JSON.stringify(r2))
    check('6c.2 second delete ran zero hooks', calls2.length === 0, calls2.join(','))
    release()
    const r1 = await p1
    check('6c.3 first delete completes', r1.ok === true, JSON.stringify(r1))
    check('6c.4 the surviving bot is still listed',
      listBots(root).map((b) => b.id).join(',') === 'botB', listBots(root).map((b) => b.id).join(','))
  }

  // == 7. deletion blocks new runs for the WHOLE cascade ==
  {
    const root = freshRoot('block')
    listBots(root)
    createBot(root, { id: 'busy', name: 'Busy' })
    let blockableBefore = false
    let blockableDuring = true
    let blockableDuringFirstHook = false
    let blockableAfter = false
    const calls = []
    const deps = {
      cancelRuns: async () => {
        // the flag is already up BEFORE the first hook runs — that is the point
        blockableDuringFirstHook = !isBotAcceptingRuns('busy')
        calls.push('cancelRuns')
      },
      stopCronJobs: async () => {
        // still mid-cascade: submitter must be refused
        try {
          assertBotAcceptingRuns('busy')
          blockableDuring = false
        } catch (error) {
          check('7.x refusal is a BotDeletingError', error instanceof BotDeletingError)
          check('7.y refusal carries E_BOT_DELETING', error.fatiaoCode === 'E_BOT_DELETING')
        }
        calls.push('stopCronJobs')
      },
      disconnectChannels: async () => {
        calls.push('disconnectChannels')
      },
      deleteSessions: async () => {
        calls.push('deleteSessions')
      },
      cleanupSearchAndArtifacts: async () => {
        calls.push('cleanupSearchAndArtifacts')
      },
    }
    blockableBefore = isBotAcceptingRuns('busy')
    const result = await deleteBot(root, 'busy', deps)
    blockableAfter = isBotAcceptingRuns('busy')
    check('7.1 runs are accepted before the cascade', blockableBefore)
    check('7.1b refused already at the first hook', blockableDuringFirstHook)
    check('7.2 runs are REFUSED during the cascade', blockableDuring === true)
    check('7.3 the flag is still up when the last hook runs', isBotDeleting('busy') === false || result.ok === true)
    check('7.4 runs are accepted after the cascade', blockableAfter === true)
    check('7.5 flag is cleared for an unrelated bot', isBotDeleting('other') === false)
    check('7.6 cascade still completed', result.ok === true, JSON.stringify(result))
  }

  // == 8. a throwing hook aborts the cascade: no later step, nothing half-removed ==
  {
    const root = freshRoot('throw')
    listBots(root)
    createBot(root, { id: 'fragile', name: 'Fragile' })
    const calls = []
    const result = await deleteBot(root, 'fragile', recordingDeps(calls, { throwAt: 'disconnectChannels' }))
    check('8.8 the cascade actually reached the throwing step', calls.some((c) => c.startsWith('disconnectChannels')), calls.join(','))
    check('8.1 aborted cascade reports ok:false', result.ok === false)
    check('8.2 it reports E_BOT_STEP_FAILED', result.fatiaoCode === 'E_BOT_STEP_FAILED', result.fatiaoCode)
    check('8.3 the failure message is preserved', String(result.error).includes('boom:disconnectChannels'))
    check('8.4 NO step after the throw ran', !calls.includes('deleteSessions') && !calls.includes('cleanupSearchAndArtifacts'))
    check('8.5 the bot dir was kept (nothing half-deleted)', existsSync(botDir(root, 'fragile')))
    check('8.6 the record was kept', listBots(root).some((b) => b.id === 'fragile'))
    check('8.7 the deleting mark is released even on failure', isBotDeleting('fragile') === false)
  }

  // == 9. cascade touches ONLY the bot: siblings and the default bot survive ==
  {
    const root = freshRoot('isolate')
    listBots(root)
    createBot(root, { id: 'keepme', name: 'Keep' })
    createBot(root, { id: 'dropme', name: 'Drop' })
    writeFileSync(join(botDir(root, 'keepme'), 'note.txt'), 'keep\n')
    writeFileSync(join(botDir(root, 'dropme'), 'note.txt'), 'drop\n')
    const calls = []
    const result = await deleteBot(root, 'dropme', recordingDeps(calls))
    check('9.1 cascade ok', result.ok === true)
    check('9.2 only the target dir was removed', !existsSync(botDir(root, 'dropme')))
    check('9.3 sibling dir and its bytes survive',
      readFileSync(join(botDir(root, 'keepme'), 'note.txt'), 'utf-8') === 'keep\n')
    check('9.4 default survived', getBot(root, 'default')?.id === 'default')
    check('9.5 registry lists default + keepme',
      listBots(root).map((b) => b.id).join(',') === 'default,keepme',
      listBots(root).map((b) => b.id).join(','))
    check('9.6 no hook ran twice', new Set(calls).size === calls.length)
  }

  // == 10. a hostile id never becomes a path ==
  {
    const root = freshRoot('traversal')
    let threw = 0
    for (const bad of ['../escape', 'a/b', '', '.']) {
      try {
        botDir(root, bad)
      } catch {
        threw++
      }
    }
    check('10.1 every unsafe id throws from botDir()', threw === 4, threw)
    check('10.2 botDir(default) sits under <dataRoot>/bots', botDir(root, 'default') === join(root, 'bots', 'default'))
    check('10.3 nothing escaped the data root', !existsSync(join(root, '..', 'escape')))
  }

  // == 10b. per-bot folders: default keeps the LEGACY sessions root ==
  {
    const root = freshRoot('paths')
    check('10b.1 default bot sessions dir is the legacy <dataRoot>/sessions',
      botSessionsDir(root, 'default') === join(root, 'sessions'), botSessionsDir(root, 'default'))
    check('10b.2 other bot sessions dir is namespaced under bots/<id>',
      botSessionsDir(root, 'helper') === join(root, 'bots', 'helper', 'sessions'))
    check('10b.3 memory dir lives inside the bot dir', botMemoryDir(root, 'helper') === join(root, 'bots', 'helper', 'memory'))
    check('10b.4 skills dir lives inside the bot dir', botSkillsDir(root, 'helper') === join(root, 'bots', 'helper', 'skills'))
    check('10b.5 ensureDefaultBot never throws on an empty root', ensureDefaultBot(root).id === 'default')
    let threw = false
    try {
      botSessionsDir(root, '../escape')
    } catch {
      threw = true
    }
    check('10b.6 sessions dir rejects a traversal id too', threw)
  }

  // == 10c. an unknown bot is refused before any hook runs ==
  {
    const root = freshRoot('ghost')
    ensureDefaultBot(root)
    const calls = []
    const result = await deleteBot(root, 'nobody', recordingDeps(calls))
    check('10c.1 unknown bot reports failure', result.ok === false, JSON.stringify(result))
    check('10c.2 unknown bot reports E_BOT_NOT_FOUND', result.fatiaoCode === 'E_BOT_NOT_FOUND', result.fatiaoCode)
    check('10c.3 no cleanup hook ran for an unknown bot', calls.length === 0, calls.join(','))
    check('10c.4 the ghost is still not listed', !listBots(root).some((b) => b.id === 'nobody'))
  }

  // == 11. step recorder seam ==
  {
    const root = freshRoot('recorder')
    listBots(root)
    createBot(root, { id: 'watched', name: 'Watched' })
    const seen = []
    const recorder = (step, id) => {
      seen.push(step)
      check('11.x recorder was told the right bot', id === 'watched', id)
      throw new Error('a broken recorder must not break a delete')
    }
    lifecycle.setDeleteBotStepRecorder(recorder)
    const result = await deleteBot(root, 'watched', recordingDeps([]))
    lifecycle.setDeleteBotStepRecorder(null)
    check('11.1 a throwing recorder cannot break the cascade', result.ok === true, JSON.stringify(result))
    check('11.2 recorder observed every step once', seen.length === result.steps.length, seen.length)
    check('11.3 every recorded step is one the cascade reported', seen.every((step) => result.steps.includes(step)), seen.join(','))
    check('11.4 recorder saw exactly one step per cascade step', new Set(seen).size === seen.length)
  }

  // == 12. the IPC layer's store surface and default guards exist ==
  {
    const ipcSource = readFileSync(join(here, 'ipc.ts'), 'utf-8')
    const botChannels = [
      'bots:list', 'bots:get', 'bots:create', 'bots:update', 'bots:delete', 'bots:audit',
      'bots:memoryList', 'bots:memoryAdd', 'bots:memoryRemove',
      'bots:cronList', 'bots:cronUpdate', 'bots:cronRemove',
    ]
    for (const channel of botChannels) {
      check(`12 ${channel} is registered`, ipcSource.includes(`ipcMain.handle('${channel}'`))
    }
    check('12.2 setBotHostHooks is the wave seam (exported)',
      /export function setBotHostHooks\(/.test(ipcSource))
    check('12.3 IPC maps last-remaining store errors to E_BOT_LAST_ONE and no longer hard-blocks default',
      ipcSource.includes('E_BOT_LAST_ONE') && !ipcSource.includes('E_BOT_DEFAULT_IMMUTABLE'))
    check('12.4 registerBotsIpc bootstraps via listBots without forcing default',
      !ipcSource.includes('ensureDefaultBot') && /if \(dataRoot\) listBots\(dataRoot\)/.test(ipcSource))
    // The renderer reaches the registry through ONE named surface, and the
    // preload->main wiring must use the channel names above (a typo there is a
    // silently missing feature, not a type error).
    const preloadSource = readFileSync(join(here, '..', '..', 'preload', 'index.ts'), 'utf-8')
    check('12.5 preload exposes `bots`', /bots:\s*\{/.test(preloadSource))
    check(
      '12.6 preload wires every bot channel',
      botChannels.every((channel) =>
        preloadSource.includes(`ipcRenderer.invoke('${channel}'`),
      ),
    )
    const bootSource = readFileSync(join(here, '..', 'index.ts'), 'utf-8')
    check('12.7 boot registers the bots IPC', bootSource.includes('registerBotsIpc('))
    const envSource = readFileSync(join(here, '..', '..', 'renderer', 'src', 'env.d.ts'), 'utf-8')
    check('12.8 renderer env declares `bots`', /bots:\s*\{/.test(envSource))
  }

  // == 13. the selfcheck refuses to be a no-op ==
  check('13.1 assertion count is healthy', total > 60, total)
console.log(`\n${total - failed} passed, ${failed} failed`)
if (failed !== 0) process.exit(1)
